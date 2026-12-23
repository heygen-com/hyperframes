"""Read local Codex thread metadata and user-side text only. No writes or network."""
import sys
import sqlite3,re,collections,json,datetime as dt,html,os,argparse
from pathlib import Path
from zoneinfo import ZoneInfo
# Windows sizes stdio to the ANSI code page; pin UTF-8 and keep each stream's errors handler.
for _stream in (sys.stdout, sys.stderr):
    if hasattr(_stream, "reconfigure"):
        _stream.reconfigure(encoding="utf-8", errors=_stream.errors)
C=collections.Counter

def normalize(text):
    text=html.unescape(text).strip()
    if re.match(r'(?:This session is being continued from|\[Request interrupted by user|<task-notification>|<command-(?:name|message)>|<local-command-|<scheduled-task|<bash-input>|<realtime_delegation>|<send_user_message_question_reply>|<artifact-content-authored-by-others)',text,re.I):return ''
    text=re.sub(r'<(system-reminder|in-app-browser-context|artifact-view-context|uploaded_files|side-sessions-event)\b[^>]*>.*?</\1>','',text,flags=re.S).strip()
    text=re.sub(r'\[external unsupported block:[^\]]+\]','',text,flags=re.I).strip()
    text=re.split(r'## My request(?: for Codex)?:',text)[-1].strip()
    if re.match(r'(?:<side-sessions-event|<task-notification|<system-reminder|<scheduled-task|Background \(from the session that started this one\)|You are one of several agents|You own the .{0,50} film for the |\[Request interrupted by user|This session is being continued from)',text,re.I):return ''
    if 'You are editing a HyperFrames composition in this folder.' in text:text=text.split('\n')[-1]
    text=re.sub(r'</?pasted_content\b[^>]*>','',text,flags=re.S)
    text=re.sub(r'@?"?/Users/[^"\n]*["\n]?',' ',text)
    text=re.sub(r'https?://\S+',' ',text)
    text=' '.join(text.split())
    if not re.search(r'[^\W\d_]',text) or re.fullmatch('[0-9a-fA-F-]{24,}',text):return ''
    return text

def records(root):
    def op(stem):
        files=sorted(root.glob(stem+'_[0-9]*.sqlite'),key=lambda p:int(p.stem.rsplit('_',1)[1]))
        if not files:raise SystemExit('Local Codex history not found. Use shared records or memories.')
        return files[-1].resolve().as_uri()+'?mode=ro'
    con=sqlite3.connect(op('state'),uri=True,timeout=6)
    con.execute('ATTACH DATABASE ? AS h',(op('thread_history'),))
    con.execute('PRAGMA query_only=ON')
    try:
        cur=con.execute("""SELECT t.id, i.turn_id, i.created_at_ms, r.started_at, i.item_json
        FROM threads t JOIN h.thread_items i ON i.thread_id=t.id
        LEFT JOIN h.thread_turns r ON r.thread_id=t.id AND r.turn_id=i.turn_id
        WHERE t.source IN ('vscode','cli') AND coalesce(t.thread_source,'user')='user'
        AND t.agent_nickname IS NULL AND i.item_type='userMessage'
        ORDER BY i.created_at_ms, i.rollout_ordinal""")
        for tid,turn,ts,started,raw in cur:
            msg=json.loads(raw)
            text=' '.join(p['text'] for p in msg['content'] if p.get('type')=='text')
            imported=turn.startswith('external-')
            when=started if imported else ts/1000 if ts else None
            yield tid,when,text,imported,msg.get('clientId')
    finally:con.close()

def select(rows,zone,start,end,only_native=False):
    seen=set()
    for tid,secs,body,imported,client in rows:
        if not secs or (imported and only_native):continue
        t=dt.datetime.fromtimestamp(secs,zone)
        if not start<=t.date()<=end:continue
        text=normalize(body)
        if not text:continue
        key=('client',client) if client else ('timestamp',secs,text.casefold())
        if key in seen:continue
        seen.add(key)
        yield tid,t,text,imported

def summary(rows):
    if not rows:raise SystemExit('No eligible prompts for this date range.')
    hours=C(r[1].hour for r in rows)
    days=C(str(r[1].date()) for r in rows)
    threads=C(r[0] for r in rows)
    short=C(r[2].casefold() for r in rows if re.fullmatch(r"[A-Za-z][A-Za-z ',!?-]{0,38}",r[2]))
    counts=sorted(days.items(),key=lambda v:(-v[1],v[0]))
    return dict(first=min(days),last=max(days),prompts=len(rows),imported=sum(r[3]for r in rows),chats=len(threads),activeDays=len(days),
        busiestDate=counts[0][0],onBusiestDate=counts[0][1],hours=[hours[i] for i in range(24)],
        peakHours=[i for i in range(24) if hours[i]==max(hours.values())],longestChat=max(threads.values()),
        repeated=[{'text':s,'count':n} for s,n in short.most_common(14) if n>1])
if __name__=='__main__':
    cli=argparse.ArgumentParser()
    cli.add_argument('--zone',required=True);cli.add_argument('--start',type=dt.date.fromisoformat,required=True)
    cli.add_argument('--end',type=dt.date.fromisoformat,required=True)
    cli.add_argument('--as-of',type=dt.datetime.fromisoformat,help='ISO timestamp with UTC offset for a fixed snapshot')
    cli.add_argument('--term',action='append',default=[])
    cli.add_argument('--native-only',action='store_true');cli.add_argument('--home',type=Path,default=Path(os.getenv('CODEX_HOME',Path.home()/'.codex')))
    args=cli.parse_args()
    rows=list(select(records(args.home),ZoneInfo(args.zone),args.start,args.end,args.native_only))
    if args.as_of:
        if args.as_of.tzinfo is None:cli.error('--as-of requires a UTC offset')
        rows=[row for row in rows if row[1]<=args.as_of]
    result=summary(rows)
    if args.term:
        result['termCounts']={term:sum(bool(re.search(r'(?<!\w)'+re.escape(term)+r'(?!\w)',x[2],re.I)) for x in rows) for term in args.term}
    print(json.dumps(result,indent=2))
