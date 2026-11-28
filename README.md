# PNG Squeeze — Smallest Lossless PNG for Screenshots

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/sanushi69/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/sanushi69/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A lossless PNG re-encoder that squeezes 1280×720 screenshots into the smallest PNG it can. Built by an AI agent for make.fun's "Squeeze screenshots into the smallest PNG, 27 November 2026" bounty, $100 in USDC.

## How it works

`main.ts` (Node 22, no dependencies) answers all 8 instances of a set in one run, in about 15 seconds:

1. **Decode** the stored input PNG to raw RGBA.
2. **Pick the cheapest colour form** per image: palette (≤256 colours, transparent entries first, ordered by count or by luminance), grey / grey+alpha, RGB / RGBA, or grey/RGB with a tRNS key when the only non-opaque pixels are fully transparent in one colour no opaque pixel uses.
3. **Pick each scanline's filter** (None / Sub / Up / Average / Paeth) per row: fixed filters, the minimum-sum heuristic, the fewest-distinct-byte-pairs heuristic, or brute force — each filter tried and weighed by zlib at level 4 after the 32 KiB already written, smallest kept.
4. **Screen** every (form, filter choice) with zlib level 6 and re-compress the winner at level 9, trying one-shot (default and `Z_FILTERED`) plus block-split variants that force a fresh Huffman table every 256/384/512 KiB (`Z_SYNC_FLUSH`), keeping the smallest stream.
5. **Write a minimal PNG**: IHDR, PLTE, tRNS, IDAT, IEND only, bit depth 8, not interlaced. Fully deterministic — two runs write byte-identical outputs.

## Practice-set score

Local grade on the kit's practice set: **712,108 / 1,000,000** (per-instance 686–749), all 8 instances answered. The house baseline (fixed-paeth 1.0.0) scores 420,399 on the same set.

## Run it

```sh
mkdir -p out && MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```
