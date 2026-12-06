import { index, jsonb, pgTable, primaryKey, text, timestamp } from 'drizzle-orm/pg-core';

export const documents = pgTable('ave_documents', {
  collection: text().notNull(),
  id: text().notNull(),
  owner: text().notNull(),
  data: jsonb().$type<Record<string, unknown>>().notNull(),
  updated: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
}, (table) => [
  primaryKey({ columns: [table.collection, table.id] }),
  index('ave_documents_collection_updated').on(table.collection, table.updated),
  index('ave_documents_collection_owner').on(table.collection, table.owner),
]);

export const sessions = pgTable('ave_sessions', {
  id: text().primaryKey(),
  owner: text().notNull(),
  device: text().notNull(),
  created: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  seen: timestamp({ withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  revoked: timestamp({ withTimezone: true, mode: 'string' }),
}, (table) => [index('ave_sessions_owner').on(table.owner)]);
