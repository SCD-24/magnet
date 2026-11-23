import { decodeEntities, htmlToText } from './html-text.js';

/** Longest value kept for one short scraped field (title, company, location, ...). */
const FIELD_MAX_CHARS = 300;
/** Longest job description text returned (the web_fetch window cap). */
export const DESCRIPTION_MAX_CHARS = 8000;
const JOB_URN = /urn:li:jobPosting:(\d+)/;
const DATETIME = /\bdatetime\s*=\s*"([^"]*)"/i;
const TAG_NAME = /^<([a-z][a-z0-9]*)/i;
const CARD_SEPARATOR = '<li';
const BASE_URL = 'https://www.linkedin.com/';

/** One job card of a search result page. */
export interface JobRow {
  title: string;
  company: string;
  location: string;
  posted: string;
  url: string;
  job_id: string;
  salary?: string;
}

/** The fields of one job posting page. */
export interface JobPosting {
  title: string;
  company: string;
  location: string;
  posted: string;
  description: string;
  description_truncated: boolean;
  criteria: { name: string; value: string }[];
}

/** Canonical job view URL for a numeric job id (slug and tracking query dropped). */
export function jobViewUrl(jobId: string): string {
  return `${BASE_URL}jobs/view/${jobId}`;
}

/** An element found by class: its opening tag and inner HTML. */
interface Found {
  open: string;
  inner: string;
}

/** First element whose opening tag holds `className`, or undefined. Linear scans only. */
function findByClass(html: string, className: string): Found | undefined {
  const at = html.indexOf(className);
  if (at === -1) return undefined;
  const lt = html.lastIndexOf('<', at);
  const gt = html.indexOf('>', at);
  if (lt === -1 || gt === -1) return undefined;
  const open = html.slice(lt, gt + 1);
  const name = TAG_NAME.exec(open)?.[1]?.toLowerCase();
  if (name === undefined) return undefined;
  const close = html.toLowerCase().indexOf(`</${name}`, gt + 1);
  return { open, inner: html.slice(gt + 1, close === -1 ? html.length : close) };
}

/** Text of an HTML fragment on one line: tags removed, entities decoded, whitespace collapsed. */
function plainText(fragment: string): string {
  const text = decodeEntities(fragment.replace(/<[^>]*>/g, ' '));
  return text.replace(/\s+/g, ' ').trim().slice(0, FIELD_MAX_CHARS);
}

function classText(html: string, className: string): string {
  const found = findByClass(html, className);
  return found === undefined ? '' : plainText(found.inner);
}

/** The `datetime` attribute of the element with `className`, else its text. */
function dateOf(html: string, className: string): string {
  const found = findByClass(html, className);
  if (found === undefined) return '';
  const attr = DATETIME.exec(found.open)?.[1];
  return attr === undefined || attr === '' ? plainText(found.inner) : plainText(attr);
}

function cardRow(card: string): JobRow | undefined {
  const jobId = JOB_URN.exec(card)?.[1];
  if (jobId === undefined) return undefined;
  const row: JobRow = {
    title: classText(card, 'base-search-card__title'),
    company: classText(card, 'base-search-card__subtitle'),
    location: classText(card, 'job-search-card__location'),
    posted: dateOf(card, 'job-search-card__listdate'),
    url: jobViewUrl(jobId),
    job_id: jobId,
  };
  const salary = classText(card, 'job-search-card__salary-info');
  return salary === '' ? row : { ...row, salary };
}

/**
 * Parse a jobs-guest search result page into job rows, in page order.
 * @param html - the page HTML.
 * @returns one row per card that carries a job id; empty when the page has none.
 */
export function parseSearchRows(html: string): JobRow[] {
  return html
    .split(CARD_SEPARATOR)
    .map(cardRow)
    .filter((r): r is JobRow => r !== undefined);
}

function criteriaOf(html: string): { name: string; value: string }[] {
  return html
    .split('description__job-criteria-item')
    .slice(1)
    .map((item) => ({
      name: classText(item, 'description__job-criteria-subheader'),
      value: classText(item, 'description__job-criteria-text'),
    }))
    .filter((c) => c.name !== '' && c.value !== '');
}

function descriptionOf(html: string): { description: string; description_truncated: boolean } {
  const found = findByClass(html, 'show-more-less-html__markup');
  const text = found === undefined ? '' : htmlToText(found.inner, BASE_URL).text;
  return {
    description: text.slice(0, DESCRIPTION_MAX_CHARS),
    description_truncated: text.length > DESCRIPTION_MAX_CHARS,
  };
}

/**
 * Parse a jobs-guest job posting page.
 * @param html - the page HTML.
 * @returns the posting fields; `title` is empty when the page is not a job posting.
 */
export function parseJobPosting(html: string): JobPosting {
  return {
    title: classText(html, 'top-card-layout__title'),
    company: classText(html, 'topcard__org-name-link'),
    location: classText(html, 'topcard__flavor--bullet'),
    posted: dateOf(html, 'posted-time-ago__text'),
    ...descriptionOf(html),
    criteria: criteriaOf(html),
  };
}
