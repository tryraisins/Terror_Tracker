"use client";

import Link from "next/link";
import { useCallback, useContext, useEffect, useMemo, useState } from "react";
import { EmptyState, ErrorState } from "@/components/DataState";
import { Locator } from "@/components/icons";
import { PageSkeleton } from "@/components/PageState";
import { LinkPreview, NativeShareButton, ShareContext } from "@/components/Share";
import { ColumnChart } from "@/components/Viz";
import {
  STATUS_COPY, dayText, describeAttacker, distinctSources, leadSentence, locationQuote, missingSentence,
  placeParts, publisherInitials, recordFigures, whenSentence, whereSentence, type Figure,
} from "@/lib/incident-copy";
import { IncidentRecord } from "@/lib/incident-view";
import { SITE_URL } from "@/lib/site-config";
import { fmt, placeName, stateSlug, toSummaryRow, total } from "@/lib/summary";
import { useSummary } from "@/lib/use-summary";

const SHOWN_SOURCES = 3;

const stamp = (value?: string | null) => {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? null : new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Africa/Lagos" }).format(date);
};

function StatusIcon({ tone }: { tone: "ok" | "warn" | "neutral" }) {
  const path = tone === "ok" ? <path d="M3.5 8.5l3 3 6-7" /> : tone === "warn" ? <><path d="M8 2.5v3M8 10.5v3M2.5 8h3M10.5 8h3" /><circle cx="8" cy="8" r="1.6" /></> : <><circle cx="8" cy="8" r="5.5" /><path d="M8 5v3.5M8 11h.01" /></>;
  return <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" aria-hidden="true">{path}</svg>;
}

export default function IncidentDetailPage({ id, initialRecord }: { id: string; initialRecord: IncidentRecord | null }) {
  const [record, setRecord] = useState<IncidentRecord | null>(initialRecord); const [loading, setLoading] = useState(!initialRecord); const [failed, setFailed] = useState(false); const [notFound, setNotFound] = useState(false); const [offline, setOffline] = useState(false);
  const [allSources, setAllSources] = useState(false);
  const load = useCallback(async () => {
    if (!id) return;
    try {
      const response = await fetch(`/api/attacks/${id}`, { cache: "no-store" });
      if (response.status === 404) { setNotFound(true); return; }
      if (!response.ok) throw new Error("Record unavailable");
      const payload = await response.json();
      setRecord(payload.attack as IncidentRecord);
      setFailed(false);
      setNotFound(false);
    } catch {
      setOffline(typeof navigator !== "undefined" && !navigator.onLine);
      setFailed(true);
    } finally { setLoading(false); }
  }, [id]);
  const retry = useCallback(() => {
    setLoading(true);
    setFailed(false);
    setNotFound(false);
    setOffline(typeof navigator !== "undefined" && !navigator.onLine);
    void load();
  }, [load]);
  useEffect(() => {
    const task = window.setTimeout(() => { void load(); }, 0);
    return () => window.clearTimeout(task);
  }, [load]);
  const summary = useSummary();
  const row = useMemo(() => record ? toSummaryRow(record) : null, [record]);
  const stateRows = useMemo(() => summary.data && row ? summary.data.records.filter((item) => item.s === row.s) : [], [summary.data, row]);

  if (loading && !record) return <PageSkeleton title="Incident" />;
  if (notFound) return <EmptyState title="Record not found" action={<Link className="btn" href="/incidents">Browse incidents</Link>}>This record may not exist or may no longer be included in the public record.</EmptyState>;
  if (failed && !record) return <ErrorState offline={offline} retry={retry} />;
  if (!record || !row) return null;

  const status = STATUS_COPY[record.status] ?? STATUS_COPY.unconfirmed;
  const place = placeParts(record.location);
  const heading = placeName(row);
  const subline = place.stateOnly ? "Exact place not reported" : [place.town && place.lga ? `${place.lga} LGA` : "", place.state.replace(/^the /, "")].filter(Boolean).join(", ");
  const figures = recordFigures(record).filter((item) => item.figure.kind === "value");
  const missing = missingSentence(record);
  const sources = distinctSources(record.sources);
  const shownSources = allSources ? sources : sources.slice(0, SHOWN_SOURCES);
  const first = sources.find((source) => source.publishedAt);
  const created = stamp(record.createdAt); const updated = stamp(record.updatedAt);
  const where = locationQuote(record.location.notes);
  const day = dayText(record.date);

  return <div className="inc-page">
    <nav className="crumbs" aria-label="Breadcrumb"><Link href="/incidents">Incidents</Link><span aria-hidden="true">/</span><Link href={`/states/${stateSlug(row.s)}`}>{row.s}</Link><span aria-hidden="true">/</span><span>{heading}</span></nav>
    {failed ? <div className="notice">The record could not be refreshed. This is the last successful copy. <button type="button" className="text-link" onClick={retry}>Retry</button></div> : null}
    <div className="inc-layout">
      <div className="inc-main">
        <article className="card fact" aria-labelledby="incident-place">
          <div className="fact-status"><span className={`status-label status-label--${status.tone}`}><StatusIcon tone={status.tone} />{status.label}</span><span className="fact-status__why">{status.text}</span></div>
          <div className="fact-head">
            <div style={{ minWidth: 0 }}>
              <h1 id="incident-place" className={heading.length > 18 ? "long" : undefined}>{heading}</h1>
              <p className="fact-where">{subline}{record.datePrecision === "exact_day" || !record.datePrecision ? day ? <span className="fact-date">{day}</span> : null : null}</p>
            </div>
            <Locator state={row.s} />
          </div>
          <p className="fact-lead">{leadSentence(record)}</p>

          {figures.length ? <div className="impact-tiles" aria-label="Reported toll">{figures.map(({ key, label, tone, figure }) => {
            const value = figure as Extract<Figure, { kind: "value" }>;
            return <div key={key} className={`impact impact--${tone}`}><span className="impact__label"><span className="key" />{label}</span><b>{value.big}</b>{value.quote ? <q>{value.quote}</q> : null}</div>;
          })}</div>
            : <div className="no-toll"><b>No toll in the reports yet</b>We add figures only when a cited report states them. This page updates when one does.</div>}
          {figures.length && missing ? <p className="impact-missing">{missing}</p> : null}

          <dl className="know">
            <dt>Who</dt><dd>{describeAttacker(record.group).who}</dd>
            <dt>Where</dt><dd>{whereSentence(record.location)}{where ? <blockquote className="quote"><span>From the report</span>&ldquo;{where}&rdquo;</blockquote> : null}</dd>
            <dt>When</dt><dd>{whenSentence(record)}{record.dateEvidence ? <blockquote className="quote"><span>From the report</span>&ldquo;{record.dateEvidence}&rdquo;</blockquote> : null}</dd>
          </dl>
          <p className="fact-title">Record title: {record.title}</p>
        </article>

        <section className="card" aria-labelledby="sources-title">
          <h2 id="sources-title">{sources.length} news {sources.length === 1 ? "report" : "reports"}</h2>
          <p className="card-sub">{first ? `First published by ${first.publisher || "an unnamed publisher"} on ${stamp(first.publishedAt)}. ` : ""}Each opens on the publisher&apos;s site.</p>
          {sources.length ? <ul className="srcs" id="incident-sources">{shownSources.map((source, index) => <li key={`${source.url}-${index}`}>
            <a className="src" href={source.url} target="_blank" rel="noopener noreferrer">
              <span className="src__pub" aria-hidden="true">{publisherInitials(source.publisher)}</span>
              <span style={{ minWidth: 0 }}><b>{source.publisher || "Publisher not recorded"}{source === first ? <span className="src__first">First report</span> : null}</b><span className="src__title">{source.title || "Title not recorded"}</span></span>
              {source.publishedAt ? <time dateTime={source.publishedAt}>{stamp(source.publishedAt)}</time> : <span className="src__time">Date not recorded</span>}
              <span className="sr-only"> (opens in a new tab)</span>
            </a></li>)}</ul> : <p className="dim" style={{ margin: "12px 0 0" }}>No source links were returned for this record.</p>}
          {sources.length > SHOWN_SOURCES ? <button type="button" className="btn src-more" aria-expanded={allSources} aria-controls="incident-sources" onClick={() => setAllSources(!allSources)}>{allSources ? "Show fewer" : `Show all ${sources.length} reports`}</button> : null}
          <div className="history"><span><b>Attack</b> {dayText(record.date, false) || "date not established"}</span>{created ? <span><b>Added</b> {created}</span> : null}{updated && updated !== created ? <span><b>Updated</b> {updated}</span> : null}<span>Times are West Africa Time</span></div>
          <div className="card-foot"><span>Something wrong or missing?</span><Link className="text-link" href="/about#corrections">How corrections work</Link></div>
        </section>
      </div>

      <aside className="inc-rail">
        {stateRows.length && summary.data ? <section className="card" aria-labelledby="state-title">
          <div className="rail-head"><h2 id="state-title">{row.s} in {summary.data.year}</h2><Link className="text-link" href={`/states/${stateSlug(row.s)}`}>State page</Link></div>
          <div className="rail-tiles">
            <div><span>Attacks</span><b>{fmt(stateRows.length)}</b></div>
            <div><span><span className="key" style={{ color: "var(--killed)" }} />Killed</span><b>{fmt(total(stateRows, "killed"))}</b></div>
            <div><span><span className="key" style={{ color: "var(--abducted)" }} />Abducted</span><b>{fmt(total(stateRows, "abducted"))}</b></div>
          </div>
          <div className="rail-chart-title">Attacks per month</div>
          <ColumnChart rows={stateRows} period="year" measure="attacks" today={summary.data.today} height={130} compact />
          <ul className="rail-others">{stateRows.filter((item) => item.id !== row.id).slice(0, 3).map((item) => <li key={item.id}><Link href={`/incidents/${item.id}`}><span><span className="t">{placeName(item)}</span><span className="s">{item.t}</span></span><span className="dim">{Number(item.d.slice(8))} {new Date(`${item.d}T12:00:00Z`).toLocaleString("en-GB", { month: "short", timeZone: "UTC" })}</span></Link></li>)}</ul>
        </section> : null}
        <section className="card share-box" aria-labelledby="share-title">
          <h2 id="share-title">Share</h2><p className="card-sub">The link opens with this preview.</p>
          <div style={{ marginTop: 12 }}><LinkPreview row={row} /></div>
          <div className="share-box__row"><NativeShareButton row={row} /><CopyLink url={`${SITE_URL}/incidents/${record._id}`} /></div>
          <MoreWays row={row} />
        </section>
      </aside>
    </div>
    <div className="m-share"><NativeShareButton row={row} /><CopyLink url={`${SITE_URL}/incidents/${record._id}`} /></div>
  </div>;
}

function MoreWays({ row }: { row: ReturnType<typeof toSummaryRow> }) {
  const open = useContext(ShareContext);
  return <button type="button" className="text-link share-box__more" onClick={() => open(row)}>WhatsApp, X, Telegram and more</button>;
}

function CopyLink({ url }: { url: string }) {
  const [done, setDone] = useState(false);
  return <button type="button" className="btn" onClick={async () => { try { await navigator.clipboard.writeText(url); setDone(true); } catch { setDone(false); } }}>{done ? "Link copied" : "Copy link"}</button>;
}
