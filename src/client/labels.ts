import type { AiPolicy, Note, ReadStatus } from "../shared/library";

export const readStatusLabels: Record<ReadStatus, string> = { queued: "Queued", reading: "Reading", done: "Done" };
export const aiPolicyLabels: Record<AiPolicy, string> = {
  cloud_ok: "Cloud or local",
  local_only: "Local models only",
  no_ai: "Disable AI",
};
export const noteTypeLabels: Record<Note["noteType"], string> = {
  highlight: "Highlight",
  paper: "Paper",
  claim: "Claim",
  question: "Question",
  free: "Free note",
};
export const sectionLabels: Record<NonNullable<Note["sectionHint"]>, string> = {
  introduction: "Introduction",
  methods: "Methods",
  results: "Results",
  discussion: "Discussion",
};
