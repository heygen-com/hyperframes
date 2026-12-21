"""Aggregate local surface-specific session logs. No data leaves the machine."""
import sys
import json,datetime as dt,re,sqlite3,os,subprocess,argparse,contextlib
from collections import Counter,defaultdict
from pathlib import Path
from zoneinfo import ZoneInfo
from logs import select,records,summary
from trusted_program import find_program
# Windows sizes stdio to the ANSI code page; pin UTF-8 and keep each stream's errors handler.
for _stream in (sys.stdout, sys.stderr):
    if hasattr(_stream, "reconfigure"):
        _stream.reconfigure(encoding="utf-8", errors=_stream.errors)

def instant(s):
    if isinstance(s,(float,int)):return s
    return dt.datetime.fromisoformat(s.replace('Z','+00:00')).timestamp() if s else None

def claude(folder,usage,report):
    # Top-level JSONL files contain main sessions. Skip nested agent transcripts.
    seen=set()
    for path in sorted(folder.glob('*/*.jsonl')):
        with path.open('rb') as f:
            for line in f:
                if b'"type":"user"' not in line and b'"type":"assistant"' not in line and b'"type": "user"' not in line and b'"type": "assistant"' not in line:continue
                try:r=json.loads(line)
                except ValueError:report['invalid']+=1;continue
                if r.get('isSidechain') or r.get('isMeta') or r.get('isCompactSummary') or r.get('isApiErrorMessage'):continue
                kind=r.get('type')
                if kind not in ['user','assistant']:continue
                msg=r.get('message',{})
                if not isinstance(msg,dict) or msg.get('role')!=kind:continue
                sid=r.get('sessionId',path.stem)
                when=instant(r.get('timestamp'))
                if not when:continue
                if kind=='assistant':
                    u=msg.get('usage',{})
                    k=msg.get('id') or r.get('requestId')
                    if not k or k in seen or not u or msg.get('model')=='<synthetic>':continue
                    num=sum(u.get(t,0) or 0 for t in ['input_tokens','output_tokens','cache_creation_input_tokens','cache_read_input_tokens'])
                    if num:
                        usage.append((sid,when,num));seen.add(k)
                    continue
                body=msg.get('content')
                if isinstance(body,list):
                    if any(p.get('type')=='tool_result' for p in body):continue
                    body=' '.join(p.get('text','') for p in body if p.get('type')=='text')
                if not isinstance(body,str) or re.match(r'\s*<(?:teammate-message|session-start-hook|hook-|user-prompt-submit-hook|local-command|ide_opened_file>.*?</ide_opened_file>\s*$)',body,re.S):continue
                yield sid,when,body,False,r.get('uuid')

def codex_tokens(root,report):
    db=sorted(root.glob('state_[0-9]*.sqlite'),key=lambda x:int(x.stem.split('_')[-1]))[-1]
    with contextlib.closing(sqlite3.connect(db.resolve().as_uri()+'?mode=ro',uri=True)) as con:
        files=con.execute("""SELECT id,rollout_path,tokens_used FROM threads WHERE source IN ('cli','vscode')
              AND coalesce(thread_source,'user')='user' AND agent_nickname IS NULL AND tokens_used>0""").fetchall()
    for sid,p,account in files:
        path=Path(p)
        if not path.is_file():path=Path(p+'.zst')
        if not path.is_file():report['missingRollouts']+=1;continue
        proc=None
        if path.suffix=='.zst':
            proc=subprocess.Popen([find_program('zstd'),'-qdc',str(path)],stdout=subprocess.PIPE)
            f=proc.stdout
        else:f=path.open('rb')
        prev=0
        with f:
            for line in f:
                if b'"token_count"' not in line or len(line)>65536:continue
                try: obj=json.loads(line)
                except ValueError:report['invalid']+=1;continue
                e=obj.get('payload') or {}
                if obj.get('type')!='event_msg' or e.get('type')!='token_count' or not e.get('info'):continue
                val=(e['info'].get('total_token_usage') or {}).get('total_tokens')
                if not isinstance(val,int):continue
                # Only count increases. A repeated context snapshot adds zero.
                when=instant(obj.get('timestamp'))
                if val>prev and when:yield sid,when,val-prev
                prev=max(prev,val)
        if proc and proc.wait()!=0:raise SystemExit('Cannot decompress local usage log')
        if prev!=account:report['differentThreadTotals']+=1
        report['comparedThreads']+=1

def chatgpt(path):
    # A local ChatGPT conversations.json file. Each unique user-authored node once.
    for c in json.loads(path.read_text(encoding='utf-8')):
        for k,n in c.get('mapping',{}).items():
            m=n.get('message') or {}
            if m.get('author',{}).get('role')!='user' or m.get('metadata',{}).get('is_visually_hidden_from_conversation'):continue
            text=' '.join(t for t in m.get('content',{}).get('parts',[]) if isinstance(t,str))
            yield c.get('id') or c.get('conversation_id'),instant(m.get('create_time')),text,False,m.get('id') or k

def moods(rows):
    # These are independent counts of lexical cues, not estimates of sentiment.
    cues={'sunny':r'\b(?:love|loved|loving|amazing|perfect|awesome|great|excellent|beautiful|incredible|stunning|fantastic|gorgeous|brilliant|nailed|nice)\b',
          'spicy':r"\b(?:wrong|broken|hate|terrible|awful|horrible|worse|worst|bad|sucks|ugly|annoying|ridiculous|wtf|shit|fuck\w*|frustrat\w*|doesn.t work|not working|not good|try again)\b"}
    out={}
    for mood,pattern in cues.items():
        days=defaultdict(Counter)
        for _,t,text,_ in rows:
            if len(text)>350:continue
            matches=re.findall(pattern,text.lower())
            if matches:days[str(t.date())][matches[0]]+=1
        out[mood]=[dict(date=d,hits=sum(c.values()),cues=dict(c)) for d,c in sorted(days.items(),key=lambda z:(-sum(z[1].values()),z[0]))[:4]]
    return out

def collect(surface,home,zone,start,end,as_of,terms,inspect=None):
    usage=[];report=Counter()
    if surface=='claude':data=claude(home,usage,report)
    elif surface=='codex':data=records(home)
    elif surface=='chatgpt':data=chatgpt(home)
    else:raise ValueError('Unknown source')
    rows=[r for r in select(data,zone,start,end,True) if not as_of or r[1]<=as_of]
    if inspect:inspect(rows)
    result=summary(rows)
    if surface=='codex':usage=list(codex_tokens(home,report))
    days=Counter()
    for sid,secs,num in usage:
        when=dt.datetime.fromtimestamp(secs,zone)
        if start<=when.date()<=end and (not as_of or when<=as_of):days[str(when.date())]+=num
    result.update(surface=surface,cues=moods(rows),diagnostics=dict(report))
    if days:result.update(tokenLeaders=sorted(days.items(),key=lambda s:(-s[1],s[0]))[:5],tokenDays=len(days))
    result['termCounts']={term:sum(bool(re.search(r'(?<!\w)'+re.escape(term)+r'(?!\w)',x[2],re.I)) for x in rows) for term in terms}
    return result

if __name__=='__main__':
    ap=argparse.ArgumentParser()
    ap.add_argument('surface',choices=['claude','codex','chatgpt'])
    ap.add_argument('--zone',required=True);ap.add_argument('--start',type=dt.date.fromisoformat,required=True)
    ap.add_argument('--end',type=dt.date.fromisoformat,required=True);ap.add_argument('--as-of',type=dt.datetime.fromisoformat)
    ap.add_argument('--source',type=Path);ap.add_argument('--term',action='append',default=[])
    a=ap.parse_args()
    if a.as_of and a.as_of.tzinfo is None:ap.error('Give --as-of a UTC offset')
    root=a.source or dict(claude=Path.home()/'.claude/projects',codex=Path(os.getenv('CODEX_HOME',Path.home()/'.codex'))).get(a.surface)
    if not root:ap.error('Pass --source /path/to/conversations.json')
    print(json.dumps(collect(a.surface,root,ZoneInfo(a.zone),a.start,a.end,a.as_of,a.term),indent=2))
