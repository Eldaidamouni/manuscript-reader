import { useQuery } from "@tanstack/react-query";
import { FileText, FileX } from "lucide-react";
import { useState } from "react";
import type { Paper } from "../shared/library";
import Dialog from "./Dialog";
import Palette, { papersQuery, type Choice } from "./Palette";

/** Choose one paper of the library. With a current one, "No paper" can be chosen too. */
export default function PaperPicker({ current, choose, close }: { current: string | null; choose: (paper: Paper | null) => void; close: () => void }) {
  const [query, setQuery] = useState("");
  const papers = useQuery(papersQuery(query.trim()));
  const take = (paper: Paper | null) => () => { choose(paper); close(); };
  const choices: Choice[] = (papers.data ?? []).filter(({ id }) => id !== current).map((paper) => ({
    key: paper.id, label: paper.title, detail: [paper.authors[0], paper.year].filter(Boolean).join(", "), icon: FileText, choose: take(paper),
  }));
  return (
    <Dialog title="Choose a paper" close={close} wide>
      {papers.isError && <p role="alert" className="reading-error">{papers.error.message}</p>}
      <Palette label="Search papers" query={query} setQuery={setQuery} choices={choices} loaded={papers.isSuccess} />
      {current && <button type="button" className="text-action palette-add" onClick={take(null)}><FileX size={15} aria-hidden="true" />No paper</button>}
    </Dialog>
  );
}
