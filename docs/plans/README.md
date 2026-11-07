# CoverPilot on Google models: plans

This repository is the Google-model line of CoverPilot. It starts from the hackathon build (Meta models, kept unchanged in the original repositories) and moves the model layer to Google, hosted only, under one project and one credential. The product rules do not change: typed, allow-listed actions verified by a second model and reverted on rejection; Confirm for material answers; identity documents blurred and redacted before any model sees them; a separate reviewer that cites pages and never changes the application.

Plans, in reading order:

1. [provider-google.md](provider-google.md): the minimum model set with exact IDs (`gemini-3.8-live` for all voice, `gemini-3.8-flash` for documents, `gemini-3.6-flash` as the independent reviewer and judge, `gemini-3.1-flash-image` for the policy card, `gemini-omni-1.2-flash` for generated video, `gemini-embedding-2` for the knowledge-base service), what the speech-to-speech model changes, residency and terms, order of work.
2. [platform-generalisation.md](platform-generalisation.md): the domain-pack boundary that turns the insurance product into a platform, the adapter SDK for existing forms, roles as packs, channels.
3. [spec-disclosure-companion-and-claims-guardian.md](spec-disclosure-companion-and-claims-guardian.md): the next two agents.
4. [market-readiness.md](market-readiness.md): evidence, privacy, regulatory position, pilot, scale, security, cost, sequence.
9. [market-sizing.md](market-sizing.md): bottom-up sizing from policies and loans, the contact-centre channel, and the voice-AI category figures with their caveats.
8. [partner-brief-ccaas.md](partner-brief-ccaas.md): the one-page brief for a contact-centre platform partner, written for their product manager.
7. [market-landscape.md](market-landscape.md): who already has what (voice form widgets, human co-browse, Indian insurance telephony, autonomous browser agents) and where CoverPilot sits.
6. [sdk-and-cobrowse.md](sdk-and-cobrowse.md): open-source co-browse libraries assessed (Pipecat client SDK, rrweb, Copresence) and the embeddable SDK for customer websites.
5. [world-class-bar.md](world-class-bar.md): the bar above market-ready: outcomes, audit-grade evidence, a one-page trust policy, privacy to GDPR grade, utility-grade reliability, accessibility, security certification, platform quality, product feel.

First engineering milestone: provider adapters for the Next.js routes (OCR, ID location, box agreement, policy card) on `gemini-3.8-flash` with `gemini-3.6-flash` as the second vote, with the identity-shield measurements re-run and published.
