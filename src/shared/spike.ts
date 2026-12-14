import { z } from 'zod'

const ratio = z.number().min(0).max(1)

export const highlightRectSchema = z
  .object({ left: ratio, top: ratio, right: ratio, bottom: ratio })
  .refine(({ left, top, right, bottom }) => left < right && top < bottom, {
    message: 'Highlight rectangles must have positive width and height.',
  })

export const highlightInputSchema = z.object({
  pageNumber: z.number().int().positive(),
  quote: z.string().trim().min(1),
  rects: z.array(highlightRectSchema).min(1),
})

export const highlightSchema = highlightInputSchema.extend({ id: z.ulid() })

export type HighlightInput = z.infer<typeof highlightInputSchema>
export type Highlight = z.infer<typeof highlightSchema>
