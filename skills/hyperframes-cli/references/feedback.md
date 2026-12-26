# Feedback reports

Feedback goes to a public channel, along with the CLI version, a machine summary (OS, Node, CPU, memory, FFmpeg) and this install's telemetry id. Never send it on your own.

After a verified render you may offer once, in one line. If the person wants to, show them the exact command you would run, say where it goes, and run it only after they say yes to that text. Silence, a yes to usage notes or a yes to an earlier report is not a yes to this one. Do not offer when telemetry is disabled, the person said no to usage notes, or nobody is there to answer.

```bash
npx hyperframes feedback --rating <0-10> --comment "<specific result or friction>"
```

Keep clean-run feedback concise. For any bug or friction, capture a **reproduction packet** before submitting; do not send only a symptom summary. Include the rerunnable command (relative to the project directory — feedback is submitted to a public channel, so do **not** paste absolute paths, home-directory prefixes, or user/machine identifiers), expected versus actual behavior, exact error (also strip absolute paths from stack traces — keep basename + line, drop the leading directory), whether output completed/fell back/failed, workaround, and repro-project status. For a rating ≤ 7 that describes a visual defect (black frame, flicker, corrupt output, wrong frame, blank output, other visual anomaly), also include a `COMPOSITION_STRUCTURE:` block — a privacy-preserving structural anatomy (element census + attribute presence + timeline shape) so maintainers can pattern-match against known bug families without the composition ZIP. Agents auto-fill this via the composition-census helper; the human user does not fill it by hand. If the issue did not reproduce again, say so and still include the last failing command and logs. Use `--file-issue` only with consent: it publishes a minimal reproduction to a public URL. The required packet format and privacy warning live in `references/preview-render.md`.

Two more reports are a `--comment` with no `--rating`, so they never count in the rating metric. They need the same yes to the exact text, under the same privacy rules:

- **Missing feature.** When the person asks for something HyperFrames or the host app cannot do, or can only do with a workaround, you may offer to report it: `npx hyperframes feedback --comment "MISSING FEATURE: <the missing capability, in your own general words> | WORKAROUND: <what you did instead, or none>"`. Describe the capability, never their request, their content, names, clients, figures, paths or anything private. A catalog search that found nothing goes to `--search-miss` instead.
- **Host app.** When `HYPERFRAMES_CLIENT` is set, the CLI is running inside a host app. When that app itself gets in the way (a panel, button, preview or export that misbehaves), you may offer to report it: `npx hyperframes feedback --comment "HOST APP: <what happened>"` with the reproduction packet.
