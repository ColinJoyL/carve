"use client";

import type { ViewerMode } from "@/lib/store";

export type StepId = "upload" | "subject" | "matte" | "export";

interface Props {
  /** Did the project have any sequences/plates? Step 1 is done if so. */
  hasContent: boolean;
  /** Has any Auto/Prompt/Search succeeded for the active frame? Or is there
   *  at least one matte source in the queue? Step 2 is done either way. */
  hasSubject: boolean;
  /** Has Matte succeeded for the active frame? */
  hasMatte: boolean;
  /** Current mode — pins the "current step" highlight when a step isn't
   *  yet done. Auto/Prompt/Search → Subject step, Matte → Matte step. */
  mode: ViewerMode;
  /** Jump-back affordances. The stepper isn't just a status display — it's
   *  also a way to retreat to an earlier step ("I picked the wrong subject,
   *  go back to Auto"). Click handlers focus that step's panel. */
  onJump: (step: StepId) => void;
}

const STEPS: { id: StepId; label: string; verb: string }[] = [
  { id: "upload", label: "Upload", verb: "Drop sequence" },
  { id: "subject", label: "Subject", verb: "Find subject" },
  { id: "matte", label: "Matte", verb: "Refine alpha" },
  { id: "export", label: "Export", verb: "Ship the plates" },
];

/**
 * Thin progress strip at the top of the project view. Tells the artist
 * exactly where they are in the four-step flow and lets them rewind:
 *
 *    [✓ Upload] ──── [● Subject] ──── [○ Matte] ──── [○ Export]
 *
 * Visual rules: done = emerald check, current = emerald ring + label,
 * pending = zinc dot, all neutral text otherwise. No icons elsewhere so
 * the stepper carries the only "iconography" weight on the page.
 */
export default function Stepper({
  hasContent,
  hasSubject,
  hasMatte,
  mode,
  onJump,
}: Props) {
  // Map mode → which step the user is currently focused on. If the step is
  // already done we still highlight it so they know what their CURRENT mode
  // is editing — done doesn't mean "leave".
  const currentByMode: Record<ViewerMode, StepId> =
    mode === "matte" ? { auto: "subject", prompt: "subject", search: "subject", matte: "matte" } as Record<ViewerMode, StepId>
    : { auto: "subject", prompt: "subject", search: "subject", matte: "matte" } as Record<ViewerMode, StepId>;
  const focusStep: StepId = currentByMode[mode];

  const isDone = (id: StepId) =>
    id === "upload" ? hasContent
    : id === "subject" ? hasSubject
    : id === "matte" ? hasMatte
    : false; // export never marks itself "done" — it's an action, not a milestone

  return (
    <nav
      aria-label="Workflow progress"
      className="flex shrink-0 items-center gap-1.5 border-b border-zinc-800/80 bg-zinc-950 px-4 py-2"
    >
      {STEPS.map((step, i) => {
        const done = isDone(step.id);
        const focused = step.id === focusStep;
        return (
          <div key={step.id} className="flex items-center gap-1.5">
            <button
              onClick={() => onJump(step.id)}
              aria-current={focused ? "step" : undefined}
              className={[
                "group flex items-center gap-2 rounded-full border px-2.5 py-1 text-[11px] font-medium transition-colors",
                focused
                  ? "border-emerald-500/70 bg-emerald-950/40 text-emerald-200"
                  : done
                    ? "border-emerald-900/40 bg-zinc-900 text-emerald-300/80 hover:border-emerald-700/60"
                    : "border-zinc-800 bg-zinc-900/40 text-zinc-500 hover:border-zinc-700 hover:text-zinc-300",
              ].join(" ")}
            >
              <span
                aria-hidden
                className={[
                  "flex h-4 w-4 items-center justify-center rounded-full text-[10px] font-bold",
                  done
                    ? "bg-emerald-500 text-emerald-950"
                    : focused
                      ? "bg-emerald-500/30 text-emerald-200 ring-1 ring-emerald-400/70"
                      : "bg-zinc-800 text-zinc-500",
                ].join(" ")}
              >
                {done ? "✓" : i + 1}
              </span>
              <span>{step.label}</span>
            </button>
            {i < STEPS.length - 1 && (
              <span
                aria-hidden
                className={`h-px w-6 ${done ? "bg-emerald-700/60" : "bg-zinc-800"}`}
              />
            )}
          </div>
        );
      })}

      <span className="ml-auto font-mono text-[10.5px] text-zinc-500">
        {STEPS.find((s) => s.id === focusStep)?.verb}
      </span>
    </nav>
  );
}

export function jumpStepToMode(step: StepId): ViewerMode | null {
  // Defaults a stepper click to a sensible mode. Subject step goes to Auto
  // (the most permissive starter); Matte step goes to Matte. Upload/Export
  // don't switch mode — they're handled by the caller.
  if (step === "subject") return "auto";
  if (step === "matte") return "matte";
  return null;
}
