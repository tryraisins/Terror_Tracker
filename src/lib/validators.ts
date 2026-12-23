import { z } from "zod";

export const AttackQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(2000).default(20),
  state: z.string().trim().max(100).optional(),
  group: z.string().trim().max(200).optional(),
  status: z.enum(["confirmed", "unconfirmed", "developing"]).optional(),
  startDate: z.string().datetime().optional(),
  endDate: z.string().datetime().optional(),
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional(),
  search: z.string().trim().max(200).optional(),
  sort: z.enum(["date_desc", "date_asc", "casualties_desc"]).default("date_desc"),
  casualtyType: z.enum(["killed", "injured", "kidnapped"]).optional(),
  source: z.string().trim().max(200).optional(),
});
