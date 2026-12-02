# EcoGuardians — Use of Generative AI

> **For the team to complete.** This document must accurately reflect what each member did. Fill in the `[...]` parts and delete rows that don't apply. Don't declare anything that didn't happen.

## 1. Tools used

| Tool | Vendor | Used by | Main use |
|---|---|---|---|
| Claude Code (Claude Opus model) | Anthropic | Zoubair | Presentation, technical description, install and reproduction guides, this document |
| [e.g. ChatGPT, GitHub Copilot, Gemini…] | [...] | [...] | [...] |

## 2. Tasks where AI was used

| Deliverable / part | AI-generated | AI-assisted | No AI | Owner |
|---|---|---|---|---|
| Literature research (Parts 1–4) | | [ ] | [ ] | Rim, Zoubair, Chaima, Amina |
| Part 2 report | | [ ] | [ ] | Zoubair |
| Trading API code (Node.js / Hedera) | [ ] | [ ] | [ ] | Nour |
| Flutter app | [ ] | [ ] | [ ] | Nour |
| AI models | [ ] | [ ] | [ ] | [...] |
| Repo README files | [ ] | [ ] | [ ] | [...] |
| Presentation (structure, text, layout) | ✔ (first draft) | | | Zoubair + team |
| Technical description, guides | ✔ (first draft) | | | Zoubair + team |

## 3. Significant prompt examples

**Preparing the deliverables (Claude Code)** — actual prompts:

> "[list of required deliverables] prepare this, for a 15 minute presentation"
> "everything english"

The tool read the repo code (`blockchain/`, `flutter_application_1/`, `AI-models/`) and the team's documents (work split, Part 2 report), then drafted the presentation, technical description and guides from what it found in the code.

**[Other team prompts]** — copy them verbatim, for example:

> "[prompt used for the Hedera code / the app / the models]"

## 4. Team checks and changes

| Check | How | Done by | Done? |
|---|---|---|---|
| Slide figures compared with sources (IRENA, PwC) | page-by-page review | [...] | [ ] |
| Part 4 figures added (`[__]` placeholders on the slide) | Part 4 sources | Amina | [ ] |
| Guide commands run on a clean PC | full install | [...] | [ ] |
| Test scenario run, transaction seen on HashScan | `INSTALL_RUN_TEST.md` § 4 | [...] | [ ] |
| Generated code reviewed and understood by its owner | review | [...] | [ ] |
| [changes made to generated text or code] | | | |

## 5. Limits encountered

- **Possible factual errors**: AI can state plausible but wrong figures. Measure: every figure on the slides comes from a source cited at the bottom of the slide; missing figures are left as placeholders, not invented.
- **Docs vs. code mismatch**: READMEs written early in the project referenced files that don't exist (`QUICK_START.md`, `ARCHITECTURE.md`) and made overstated claims ("production ready"). Measure: the technical description was written from the code and lists the real limits (plain-text keys, no smart contract, no tests).
- **Configuration inconsistencies** found while writing: ports (API on 3000 vs. 3001 expected by the app, clash with the NILM gateway), PostgreSQL port (5432 vs. 5433). Measure: an explicit port plan in the install guide.
- **Security**: a testnet private key is in `.env.example`. Measure: [revoke the key and replace it with a dummy value].
- [Other limits the team encountered]

## 6. How we ensured accuracy

1. Every AI-produced piece is reviewed by the member who owns that part.
2. Figures are checked against the primary source, cited on the slide.
3. The guides are validated by actually running them.
4. The demo is rehearsed before the presentation, with a backup video.
5. Each owner can explain their code without the tool.
