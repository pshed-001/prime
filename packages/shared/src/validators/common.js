import { z } from 'zod'

// Reused by every /:id route so malformed identifiers never reach Prisma (L5).
export const uuidParamSchema = z.object({
  id: z.string().uuid('id must be a valid UUID')
})
