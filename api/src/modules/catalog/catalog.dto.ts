import { z } from "zod";

const Service = z.object({ id: z.string(), name: z.string(), short: z.string(), standard: z.string(), description: z.string(), live: z.boolean() });
const Plan = z.object({ name: z.string(), price: z.string(), unit: z.string(), detail: z.string(), cta: z.string(), featured: z.boolean() });
export const CatalogOut = z.object({ services: z.array(Service), packages: z.array(Plan.extend({ features: z.array(z.string()) })), trialDefaults: z.array(z.tuple([z.string(), z.string()])), publishedAt: z.string().nullable() });
export const PlansOut = z.array(Plan);
export const ServicesOut = z.array(Service);
