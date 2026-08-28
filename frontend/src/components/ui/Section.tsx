import type { ReactNode } from "react";

interface Props {
  title: string;
  right?: ReactNode;
  children: ReactNode;
}

export default function Section({ title, right, children }: Props) {
  return (
    <section className="flex flex-col gap-2">
      <header className="flex items-baseline justify-between px-1">
        <h3 className="text-[10px] font-semibold uppercase tracking-[0.14em] text-zinc-500">
          {title}
        </h3>
        {right}
      </header>
      <div className="flex flex-col gap-2">{children}</div>
    </section>
  );
}
