# Story fields and measurement

The generator takes one private JSON object. See [demo.json](demo.json). Keep source pointers outside public copy. Check that quoted words occur in user-authored text, rather than a link preview, pasted transcript or agent response.

## Surface selection and optional scenes

Select `surface` explicitly. Use `claude` for the orange Claude Code film, `codex` for the desktop thread, `chatgpt` for the mobile interface, or `agent` for the glass-ribbon HyperFrames theme. These are narrative reconstructions. Use each app only with its own data or a clearly labeled fictional preview.

### Claude orange film

Use [claude.json](claude.json) as a schema example. Build with `node "$SKILL/scripts/build.mjs" "$PRIVATE/story.json" "$PROJECT" --surface claude`. Use the common fields below. Give the reader time to take in each reveal. Short mood quotes, punchlines of about eight words, and memory lines of about twelve words work best.

- The full 60-second edit uses both mood excerpts, prompt and chat counts, hourly totals, busiest date, observed token record, repeated prompts, a signature task, a memory and a personal title. Keep only supported scenes. Use a short source and date range such as “Claude Code · Mar 1 – Nov 30” in scope. Dates follow the reader's chosen time zone.
- Supply up to five ranked phrases. The signature highlight follows the matching phrase at any position. It can be absent from the ranking. The opening note and critical quote are independent of the ranking.
- For a real repeated moment in one conversation, optionally set `memoryStamp` to the exact phrase (20 characters maximum) and `memoryRepeats` to its verified count from 2 to 4. Use a short memorySetup as the context, then memoryPayoff for the outcome. Document the source privately in evidence.memory. For any other story, omit both stamp fields and write two short sentences. The reveal automatically becomes a two-part recollection.
- For a word close-up, pass `--term "your word"` to surfaces.py with the original scope and cutoff. Copy the term and matching termCounts value into `term` (up to 20 characters) and `termCount`, then add a short `termAside` (up to 54 characters). This counts prompts mentioning the term. Cite the count and explain the title in evidence.why. Without a term, the film uses why as the visual clue.
- The foil card uses styleProp, defaulting to the Claude spark. The guide carries the clock and heart. Hourly bars, dates, all labels, rankings and the closing card are derived from the current story. Fewer scenes keep the underlying music and omit the full-length sound-effects track.

The surface reader uses Python 3.9+ with zoneinfo. For Codex it counts only native interactive messages and uses zstd on PATH for compressed usage logs. For Claude Code it reads top-level session JSONL files in ~/.claude/projects. For ChatGPT supply an unpacked conversations.json file. --source can override the Codex home or Claude projects directory. It returns a short private list of cues. Confirm the excerpts directly against the source before including them.

- To add the opening joke, pass both sunny and spicy objects. Each takes day (up to 22 characters), quote (up to 46, without enclosing quotes) and tag (up to 58). Add evidence.moods with the source of both. The prompts with a praise or issue keyword are counted per local date, one hit in each category per message up to 350 characters, in English. Most mentions wins. Break ties by earliest date or state a tie. The keywords can match pasted examples, irony or negations. Verify the selected words independently. This is playful word counting, never a diagnosis.
- For token records, set tokens to the positive integer count, tokenDate (up to 23 characters), tokenJoke (75), tokenScope (54) and evidence.tokens. The visual rounds large numbers. When logs are partial, state coverage and use the largest *observed* day. Omit unsupported numbers. Do not infer token totals from word counts, costs or subscription details.
- Codex tokenLeaders aggregates increases in cumulative total_tokens from dated token_count events across top-level interactive rollouts. This includes cached input in the reported total. Repeated snapshots count once. Review missingRollouts, invalid and differentThreadTotals in diagnostics. An active session can change while the scan runs.
- Claude Code groups dated usage by assistant message ID, falling back to request ID. The sum covers input, cache writes, cache reads and output across available main sessions. It excludes nested agent files. These counters can include activity without a text prompt that day. They measure tokens processed and include repeated context. Do not interpret them as words the person typed or use the two products' totals to rank them against each other.
- ChatGPT counts visible user text nodes once by message ID across the supplied conversation branches. It does not estimate daily token usage. For an export with multiple files, combine and deduplicate matching node IDs before aggregating, or explicitly label a subset.

## Required for all stories

| Key | Use | Maximum length |
| --- | --- | --- |
| name, period | Preferred first name or You, then a short period label | 19, 14 |
| scope | Safe source and coverage shown on screen | 51 |
| memorySetup, memoryPayoff | First-person recollection in two short sentences. Check the actual outcome. | 66, 76 |
| persona, why | An invented friendly nickname and a specific reason | 23, 75 |
| evidence | Nonempty private source pointers for memory and why. Also stats for measured stories and favorite when used. Each is a string, up to 900 characters. | |

Optionally include memoryDate, up to 23 characters, and memoryProp and styleProp. Choose hello for the cursor, heart for affection, clock for time, director for a clapperboard and goblin for a little creature. Match props to the story. In the original HyperFrames theme, the heart passes the memory to the selected prop. Choose styleProp to suit the persona. Keep personal details out of this skill folder.

## With measured history

Copy prompts and chats together. They are positive integers, with prompts at least as large as chats. Only include other metrics supported by that same set of records.

- hours is a 24-element integer array, local midnight first. It must sum to prompts. Include timezone, a human-readable label of up to 24 characters. The graph displays actual hourly counts, including zeros. The first tied peak is featured.
- busiestDate is an ISO date. Pair it with onBusiestDate and activeDays, the number of distinct local dates with prompts. The calendar uses the provided date without converting time zones.
- repeated is an array of short phrases and their counts, highest first. Supply up to five for Claude or three for other surfaces. Use text and count keys. Text may be up to 24 characters. Keep phrases safe. If rankings cannot be confirmed, leave the list out.
- favorite and favoriteAside are optional together. Use a verbatim request without enclosing quotation marks, up to 30 characters. Explain the selection in up to 66 characters. A frequent non-greeting task can be the signature even if a greeting ranks higher. State the selection rule in the reply.
- The optional demo boolean adds a visible fictional label. Keep it off for a real story.

## With only memories

Omit prompts, chats, hours, busiestDate, onBusiestDate, activeDays and repeated. Add theme, up to 21 characters. The film will skip the missing scenes. If a verified prompt exists, give favorite and favoriteAside without a count. Otherwise skip that pair. Set scope to something like “Shared project notes · March to June”. A memory can be a moment of discovery without claiming the project shipped.

## Counter boundaries

Use Python 3.9+ with zoneinfo data. logs.py opens the latest compatible Codex state and thread-history SQLite files read-only under CODEX_HOME or ~/.codex. Override with --home for another authorized Codex data directory. Its only output is aggregate counts, short repeated text candidates and optional term counts. Treat it as private, since even a repeated phrase may be sensitive.

Local chat records can include archived and previously imported chats. The counter reads only userMessage items in top-level interactive threads. Imported rows use original turn starts. Rows with missing original times are skipped. Native rows use the message timestamp. Bounds are inclusive local dates. For an exact snapshot, pass --as-of with the time of the request as an offset-aware ISO timestamp. This keeps a busy account stable while rendering. It drops known system notices, agent handoffs, continuations, slash-command metadata and interruptions. It removes known wrappers, file paths and links, then requires text containing a letter. Matching client IDs or identical normalized text at the same timestamp are collapsed. The first eligible message represents a duplicated record. Counts reflect those filters and available history. Automatic notices in unfamiliar formats and incomplete imports can affect results.

Repeated phrases use case-insensitive whole-message matches with spaces normalized. The default shortlist is limited to simple English text up to 39 characters that occurs at least twice. Term counts are case-insensitive whole-word hits counted once per prompt. Do not treat a mention as a completed action or infer hours spent from message times. Never turn a partial archive into an all-account claim.

## Editing and portability

The Claude template lives in scripts/claude.mjs and scripts/claude/. Its sixteen positions have separate editable compositions. oranges.html and guide.html carry motion across each transition. The brand fonts resolve locally when installed. The included fallback fonts are DM Sans, Source Serif 4 including italic and IBM Plex Mono. Use 1080 × 1920 at 30 fps. Rebuild in a fresh folder to update the statistics, transitions and closing card together.

Codex and ChatGPT projects use one editable compositions/thread.html. The generator builds the visible thread from the public copy. A plan near the bottom sets the times in seconds. The default CSS recognizes local OpenAI faces. For exact rendering with authorized local web fonts, replace the corresponding fallback font-face sources in a private render copy. Keep proprietary font files out of portable builds. The supplied Source Serif 4, DM Sans and IBM Plex Mono fallbacks use the SIL Open Font License.

The agent theme has a full-duration WebGL 2 layer that evaluates flowing glass ribbons from elapsed time, blending colors across handoffs. Its HTML also exposes story copy variables. This theme uses ABC Solar Display Bold and TT Norms Pro Medium and Bold if installed, otherwise DM Sans. Rebuild changes into a new directory from JSON to keep all numbers and the share card consistent. Inspect the actual transitions and any amounts that use a different number of digits. The app templates and quote selection assume English. Translate interface labels and add appropriate glyph coverage for other languages.
