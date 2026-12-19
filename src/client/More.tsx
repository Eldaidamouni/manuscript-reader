import type { ReactNode } from "react";

/** A setting's one-line description, with its longer explanation one click away (M86). */
export default function Brief({ id, children, more }: { id?: string; children: ReactNode; more?: ReactNode }) {
  return (
    <div id={id} className="help-text brief">
      <span>{children}</span>
      {more && <details className="more-help"><summary>More</summary><div>{more}</div></details>}
    </div>
  );
}
