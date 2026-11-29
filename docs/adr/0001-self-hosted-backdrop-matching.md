# 0001. 100% Self-Hosted Backdrop Mood Matching (Wallhaven 2D + Pixabay All)

We chose a 100% self-hosted CPU-only backdrop matching pipeline (`LAION-CLAP` for audio mood listening, `BitNet b1.58 2B4T` for per-track scene/query generation, dual-source retrieval from `Wallhaven` 2D illustrations and `Pixabay` `image_type=all`, local `CLIP` for visual re-ranking, and `u2netp` for subject/negative-space scoring) over cloud multimodal LLM APIs or reusing album covers.

## Considered Options
- **Cloud multimodal LLM API (e.g., Gemini Flash):** Higher out-of-the-box visual/Korean nuance, but introduces external LLM API keys and recurring third-party dependency.
- **Local multimodal VLM (3B–4B):** Exceeds `driftwood`'s GTX 1060 3GB VRAM budget (shared with `choice.cubus.sh`) and is prohibitively slow on CPU.
- **Pixabay-only or Photo-only:** Lacks high-aesthetic 2D anime/scenic illustrations that pair naturally with instrumental, synthwave, and atmospheric tracks.
- **Album cover reuse:** Fails the visual variety goal and often contains embedded text/typography that clashes with Liquid Glass cards.

## Consequences
- Zero external LLM API keys or costs, and zero GPU VRAM contention (models load sequentially on CPU only during one-time track ingestion and unload immediately after).
- Both **Wallhaven** (SFW 16:9 2D illustrations, no API key required) and **Pixabay** (`image_type=all`, photos + stock illustrations) compete in a single unified pool scored by `CLIP` semantic alignment + `u2netp` subject/negative-space composition + a soft mood-based style bias (favoring 2D illustrations for instrumental/synthwave/dreamy tracks and photos for pop/acoustic/rock tracks).
- Top 5 mixed photo/illustration candidates are retained so `admin.cubus.sh` can switch styles or upload a custom Backdrop in one click.
