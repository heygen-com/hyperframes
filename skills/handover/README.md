# Hand-over skills

Retired skill names that directories and older guides still point to. Each folder is one short `SKILL.md` that sends the agent to `/hyperframes`, so this keeps working:

```sh
npx skills add heygen-com/hyperframes --skill <name>
```

- They hold no guidance of their own. Change `/hyperframes` instead.
- `metadata.internal` keeps them out of the skill picker and `--all`. They are not in the plugins, the skills manifest or the project templates, so nobody carries them without asking for one by name.
- The names stay in `RETIRED_SKILLS`: `npx hyperframes skills update <name>` still says where the knowledge lives.

`scripts/handover-skills.test.mjs` holds them to this.
