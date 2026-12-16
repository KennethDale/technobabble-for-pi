# technobabble for pi

A [pi](https://pi.dev) extension (`collapse.ts`) that folds tool calls and thinking blocks into one-line summaries, written in a grounded Star Trek engineering-console tone:

    ▸ RUNNING A DIAGNOSTIC ON THE CONTAINER LOGS. checking why a service restarts

- Click a row (or press ctrl+o) to open it: the summary stays where it is and the full call or thinking drops below it in an indented box.
- Summaries come from a cheap model and are cached in `~/.pi/agent/collapse-labels.json`.
- `/collapse [on|off]` toggles the folding; `/collapse ai on|off` toggles the generated summaries.

## Install

Copy `collapse.ts` to `~/.pi/agent/extensions/` and run `/reload` in pi.

## Configure

- `AI_MODEL` near the top of the file picks the summarising model (default `opencode-go/deepseek-v4.1-flash`; change it to one you have).
- `SYSTEM` and `THINK_SYSTEM` hold the prompts for the voice.
- `LEDGER` also logs usage to `~/.pi/agent/go-bg-usage.jsonl`, shared with a separate quota extension; harmless if you have none.
