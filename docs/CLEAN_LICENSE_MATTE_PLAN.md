# Clean-license matting model — medium-term plan

## Why this exists

Carve's best-quality matte engine (`vitmatte`) uses
`hustvl/vitmatte-small-composition-1k`. The HuggingFace card tags those
weights as Apache-2.0, but the model was trained on **Adobe's
Composition-1k** dataset (Xu et al. 2017, "Deep Image Matting"), which
is distributed under a non-commercial research EULA. Standard reading
of dataset licensing is that the restriction propagates to anything
trained on it, regardless of how the checkpoint itself is labelled. So:

- Internal use → fine (today's posture)
- External client deliverable → not OK

Until we own a clean-license replacement, client-bound work has to use
BiRefNet (trimap-free, MIT) or PyMatting (trimap-driven closed-form,
Apache-2.0). Both are wired up and already work; the gap vs ViTMatte
shows up on fine detail (hair on similarly-coloured backgrounds, fur,
thin transparent edges). For most VFX seg work the gap is acceptable.
For premium deliverables it isn't.

This plan replaces the ViTMatte checkpoint with one we train ourselves
on a clean dataset, in roughly one quarter.

## End state (the target)

- A single `.safetensors` file we own outright, trained only on
  AM-2k (MIT) + internal greenscreen-derived synthetic composites +
  ~500 hand-authored alphas on real client-distribution plates.
- Drop-in replacement for `hustvl/vitmatte-small-composition-1k` —
  same input contract (RGB + trimap → alpha), same processor config,
  loads through the same `VitMatteForImageMatting` class.
- Quality within 5 % on internal-test SAD vs the original ViTMatte-S.
- Apache-2.0 weights file checked into a clean release repo / model
  hub, with a license file that traces back to clean ingredients only.

## Phase 0 — baseline + infra (week 1)

Reproduce ViTMatte-S quality on a held-out internal test set with the
existing checkpoint. This is the number to beat in Phase 3.

- Pick a held-out test set: 30-50 internal plates we already have good
  alphas for (Carve users have produced these through normal usage).
  Make sure none of them touch Composition-1k content.
- Wire up SAD / MSE / Grad / Conn metrics from the matting literature.
  pymatting ships reference implementations.
- Stand up a training repo (suggest `github.com/colinjoylobo/carve-matte-train`
  or a `training/` subdir in this repo). Clone the ViTMatte authors'
  code (Apache-2.0, MIT-compatible) — we keep the *architecture* and
  recipe, only replace the *data*.
- Compute host: a **dedicated training host** is reserved for this task. The serving host is production
  (don't compete with serving traffic), and the remaining fleet hosts are off-limits
  per the current VM usage rules. Per-run target: ~1-2 days on a single
  H100, so the training host is ours for the duration of Phases 0-3.

**Deliverable:** a notebook + log that reports SAD/MSE/Grad/Conn of the
existing ViTMatte-S on the held-out set. That's our north star.

## Phase 1 — data (weeks 2-4)

Three streams in parallel.

### 1a. AM-2k (cheap, MIT)

- Pull the dataset from its release agreement page. ~2000 animal foregrounds
  with hand-annotated alphas, MIT-licensed.
- Domain mismatch warning: this is animals on simple backgrounds, not
  the human/product/VFX-plate distribution we actually serve. We use it
  as a regularizer / general "what does an alpha matte look like" prior,
  not as the only data source.

### 1b. Synthetic composites from internal greenscreen library

- Inventory the in-house greenscreen plates we already own. Key each
  one (or batch-key with the existing tools) to get clean alphas.
- Composite each keyed foreground onto N random backgrounds drawn from
  a clean-license source (suggest: COCO/OpenImages with attribution
  filtered for Apache/CC, or our own non-confidential B-roll library).
  This is exactly the trick Adobe used to build Composition-1k; the
  difference is provenance.
- Target: ~10k synthetic composites. Each foreground → 50-100 composites.
- Quality bar: alphas must be authored to production standard. Sloppy
  source alphas teach the model to produce sloppy alphas.

### 1c. Domain-adaptation alphas on real plates (~500 total)

The original plan was to hand-author all 500. Research on 2026-05-19
turned up **Corridor Key** (github.com/nikopueringer/CorridorKey) — an
open-source chroma-key unmixer from Niko Pueringer / Corridor Crew that
outputs continuous linear alpha at training-label fidelity on green/
blue-screen plates. License terms explicitly allow commercial use of
outputs (the NC clause applies to the tool, not processed pixels), but
we need to disable the optional GVM/VideoMaMa modules (NC-licensed) and
get a one-line email confirmation from `contact@corridordigital.com`
on ML-training-of-outputs before depending on it.

Revised split:

- **~300-400 greenscreen plates → Corridor Key auto-label.** Plates
  drawn from our internal greenscreen library. Spot-check each matte
  (~5-10 min QC) before adding to the training set. ~1 week of one
  person.
- **~100-200 natural-background plates → hand-author.** Plates drawn
  from past Carve sessions on real client-distribution content
  (humans, products, jewelry, fabric). Budget 2-4 hours per matte for
  the hard ones; allow ~2 weeks of artist time.

Hard prerequisites before committing to Corridor Key (any one of these
failing → fall back to hand-authoring everything):

- Written confirmation from Corridor Digital that outputs can be used
  as ML training labels.
- Optional alpha-hint modules (GVM, VideoMaMa) disabled in our runs.
- Per-plate log of which CorridorKey version produced which matte, so
  the provenance chain is auditable.

These ~500 mattes (whether auto-labeled or hand-authored) are the
domain-adaptation set; quality here determines whether the model
ships or not.

**Avoid for label generation** (would taint the dataset):

- Runway (ToS lets them train on inputs — muddies our provenance)
- Adobe Sensei cloud features (reservation language is too fuzzy)
- Cattery models with unknown training-data lineage

### Validation split

- Hold out ~50 of the hand-authored alphas as the eval set (in addition
  to the held-out test set from Phase 0). Never train on these.

**Deliverable:** a versioned dataset directory with:
- `dataset/am2k/` (foregrounds + alphas)
- `dataset/internal_greenscreen/` (keyed foregrounds + alphas)
- `dataset/internal_authored/` (RGB + alphas, with held-out split marked)
- `dataset/backgrounds/` (clean-license backgrounds for compositing)
- `dataset/MANIFEST.json` describing license provenance of every line.

## Phase 2 — training (weeks 5-7)

Start from a clean MAE-pretrained ViT-S init (the MAE checkpoints
themselves are Apache/MIT). Train the matting head + adapter neck on
the dataset from Phase 1.

### Training recipe (start point, will iterate)

- Backbone init: `facebook/vit-mae-base` reduced to ViT-S architecture,
  or any clean ViT-S checkpoint. **Do not init from the existing
  hustvl/vitmatte weights** — that would contaminate the chain.
- Optimizer: AdamW, lr 5e-4, weight decay 0.1, layerwise lr decay 0.65.
- Schedule: ~100 epochs total. Drop lr 10× at epochs 30 and 90.
- Batch size: 32 on a single H100 for ViT-S.
- Augmentation: random crop, flip, colour jitter on the RGB; identity
  on the trimap; the standard ViTMatte/MGMatting recipe.
- Loss: alpha L1 + alpha gradient + Laplacian + composition (the four
  losses from the ViTMatte paper). Reference impl in the ViTMatte repo.

### Iteration budget

- ~3-5 training runs to nail down the recipe. ~1-2 days each on a
  single H100. So ~10-15 H100-days of training compute, plus eval time.
- Track every run: SAD/MSE/Grad/Conn on Phase 0 baseline set *and* on
  the hand-authored eval split. Both need to clear the ViTMatte
  reference numbers.

**Deliverable:** at least one checkpoint that matches or exceeds
ViTMatte-S on the eval set, with a training log + reproducible config.

## Phase 3 — evaluation (week 8)

Two-track evaluation: numbers + human.

- Quantitative: SAD/MSE/Grad/Conn on both held-out sets. Within 5 % of
  ViTMatte-S is the bar; beating it is a bonus.
- Qualitative: A/B in the Carve UI. Render new-vs-old alphas side by
  side on a curated set of 20-30 plates spanning the domains we care
  about (hair, fur, glass, jewelry, soft fabric, motion blur). At least
  two artists rate each pair blind.

Decision point: ship, retrain, or escalate to ViT-B.

- If quality is within 5 % on metrics *and* artists can't reliably
  pick the original in a blind A/B, ship.
- If artists pick the original > 70 % of the time on hair/fur cases,
  retrain with more domain-specific data (more hand-authored alphas
  in the failure category).
- If neither retrain converges, accept that ViT-S can't match ViT-S
  trained on Composition-1k, and budget ~3-5 H100-days for ViT-B.

## Phase 4 — ship (weeks 9-12)

- Add `engine="vitmatte_clean"` to the matte handler. Same processor
  contract, swap the weights path.
- Behind a feature flag for one sprint to let the team gut-check it on
  real work.
- Once green, default `vitmatte` → `vitmatte_clean` for external client
  projects. Keep the legacy ViTMatte gated behind `internal=true` for
  the team's own experimentation.
- Update `README` and the matte engine's docstrings to clarify license
  posture: "vitmatte_clean is the only matte engine cleared for
  external deliverables today; vitmatte is internal-only."
- Tag a release; publish the weights file + dataset MANIFEST + training
  config to a clean release repo so the provenance chain is auditable.

## What we are not doing

- **Not** licensing Composition-1k from Adobe. The research EULA doesn't
  grant commercial rights, so even if we paid the license fee we'd still
  be in a non-commercial posture.
- **Not** training ViT-B by default. ViT-S is the right starting point;
  escalate to ViT-B only if Phase 3 forces it.
- **Not** swapping the architecture. ViTMatte's input contract (RGB +
  trimap → alpha) is what the rest of Carve assumes; replacing the
  weights underneath is a 1-day code change. Replacing the architecture
  would cascade through trimap derivation, the UI, the propagate
  pipeline, etc.

## Risks

| Risk | Likelihood | Mitigation |
|---|---|---|
| AM-2k domain mismatch (animals only) tanks quality on human/product plates | High | Domain-specific hand-authored alphas in Phase 1c carry the load |
| ViT-S can't match ViT-S(Composition-1k) on hair | Medium | Escalation budget for ViT-B in Phase 3 |
| Artists don't have ~80 hours of bandwidth for 500 hand-authored alphas | Medium | Start authoring in Phase 1 (week 2), in parallel with everything else; scope down the number if needed |
| Synthetic composites teach surface artefacts (over-fit to compositing) | Low-Med | Hand-authored set keeps the model honest on real plates |
| Compute slips: training takes longer than 1-2 days/run | Low | H100 budget has slack; can use multi-GPU |

## Decisions

- **Compute host: dedicated training host** (decided 2026-05-19). Reserved for Phases 0-3.
- **Authoring the ~500 alphas: hybrid via Corridor Key + hand-author**
  (decided 2026-05-19). ~300-400 greenscreen plates auto-labeled with
  Corridor Key, ~100-200 natural-background plates hand-authored. See
  Phase 1c. Blocking prerequisite: written confirmation from Corridor
  Digital that outputs can be used as ML training labels.
- **Public release of the checkpoint: deferred** (decided 2026-05-19).
  Revisit at end of Phase 3 when we know whether the result is
  release-worthy.
