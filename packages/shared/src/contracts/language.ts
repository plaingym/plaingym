// SPDX-License-Identifier: AGPL-3.0-only
import { z } from 'zod';
import { countries } from '../countries.js';
import { languagePacks } from '../languages.js';

const tags = languagePacks.map((pack) => pack.tag) as [string, ...string[]];
/** A shipped language pack's tag, as `locales/languages.json` lists it: what a request may choose. */
export const languageSchema = z.enum(tags).describe('A shipped language pack\'s BCP 47 tag.');
/**
 * A language as stored: any BCP 47 tag, so a reader never rejects a stored value whose pack an install no longer lists
 * (it then follows the gym's language, or English).
 */
export const storedLanguageSchema = z.string().regex(/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/).describe('A BCP 47 language tag.');
/** A country (ISO 3166 alpha-2) the country table knows; it sets date, number and money formats. */
export const regionSchema = z.string().regex(/^[A-Z]{2}$/).refine((code) => Object.hasOwn(countries, code), 'Choose a listed country')
  .describe('An ISO 3166 alpha-2 country code.');
/** A country as stored: any two capital letters (the database's own check). */
export const storedRegionSchema = z.string().regex(/^[A-Z]{2}$/).describe('An ISO 3166 alpha-2 country code.');
