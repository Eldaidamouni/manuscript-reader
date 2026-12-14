import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import type { SummaryFields } from "../shared/projects";
import { papers } from "./schema";

export const paperSummaries = sqliteTable("paper_summaries", {
  id: text("id").primaryKey(),
  paperId: text("paper_id").notNull().unique().references(() => papers.id, { onDelete: "cascade" }),
  fields: text("fields", { mode: "json" }).$type<SummaryFields>().notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
});
