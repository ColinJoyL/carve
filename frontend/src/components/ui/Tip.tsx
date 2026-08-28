"use client";

import * as RT from "@radix-ui/react-tooltip";
import type { ReactNode } from "react";

interface Props {
  children: ReactNode;
  label: ReactNode;
  shortcut?: string;
  side?: "top" | "right" | "bottom" | "left";
}

export default function Tip({ children, label, shortcut, side = "bottom" }: Props) {
  return (
    <RT.Root>
      <RT.Trigger asChild>{children}</RT.Trigger>
      <RT.Portal>
        <RT.Content
          side={side}
          sideOffset={6}
          className="z-50 select-none rounded-md border border-zinc-800 bg-zinc-950/95 px-2 py-1 text-[11px] text-zinc-100 shadow-xl backdrop-blur"
        >
          <span>{label}</span>
          {shortcut && (
            <kbd className="ml-2 rounded border border-zinc-700 bg-zinc-900 px-1.5 py-px text-[10px] font-mono text-zinc-300">
              {shortcut}
            </kbd>
          )}
        </RT.Content>
      </RT.Portal>
    </RT.Root>
  );
}
