/**
 * Message adapters: one port, several providers, and a memory double for tests.
 *
 * Import the subpath you need rather than this barrel when shipping — each provider pulls its own
 * configuration, and an install should not carry an adapter it never runs.
 */

export { createMemoryMessageSender } from './memory.ts';
export type { MemoryMessageSender } from './memory.ts';
export { createBrewMessageSender } from './brew.ts';
export type { BrewMessageSenderOptions } from './brew.ts';
export { createHttpMessageSender } from './http.ts';
export type { HttpMessageSenderOptions } from './http.ts';
export { createBrewEngagementSource, createBrewWebhookClient, BREW_ENGAGEMENT_EVENTS } from './brew-engagement.ts';
export type { BrewEngagementSourceOptions, BrewWebhookClient, BrewWebhookClientOptions, BrewWebhook } from './brew-engagement.ts';
