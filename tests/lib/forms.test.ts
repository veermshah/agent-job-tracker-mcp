import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@/db/client";
import { formAnswers } from "@/db/schema";
import { addLeads as logLeads } from "@/lib/claims";
import { claimFunnel, deleteFormAnswer, listFormAnswers, listUnanswered, matchFormAnswer, readAtsNotes, saveFormAnswer, updateFormAnswer } from "@/lib/forms";
import { createTestDb } from "../helpers/db";
import { ctxFor, seedUser } from "../helpers/fixtures";

let db: Db;
beforeEach(async () => {
  db = await createTestDb();
  await seedUser(db);
});

describe("form answers", () => {
  it("reuses the same question and prefers the same company", async () => {
    const ctx = ctxFor(db);
    await saveFormAnswer(ctx, { question: "Are you authorized to work in the US?", answer: "Yes", company: "Globex", ats: "greenhouse", answeredBy: "claude" });
    await saveFormAnswer(ctx, { question: "Are you authorized to work in the U.S.?", answer: "Yes, US citizen", answeredBy: "grok" });
    const match = await matchFormAnswer(ctx, { question: "Are you authorized to work in the US?", company: "Globex", ats: "greenhouse" });
    expect(match).toMatchObject({ found: true, answer: "Yes", answered_by: "claude" });
    expect(await db.select().from(formAnswers)).toHaveLength(2);
    await saveFormAnswer(ctx, { question: "Are you authorized to work in the US?", answer: "Yes", company: "Globex", ats: "greenhouse", answeredBy: "muse" });
    expect(await db.select().from(formAnswers)).toHaveLength(2);
  });

  it("refuses a phone number or a password", async () => {
    const ctx = ctxFor(db);
    await expect(saveFormAnswer(ctx, { question: "Phone", answer: "555-010-0199", answeredBy: "grok" })).rejects.toThrow(/not stored/);
    await expect(saveFormAnswer(ctx, { question: "Portal", answer: "password hunter2", answeredBy: "grok" })).rejects.toThrow(/not stored/);
  });

  it("flags a question with no answer, then clears it when one is saved", async () => {
    const ctx = ctxFor(db);
    const miss = await matchFormAnswer(ctx, { question: "What is your preferred first name?", company: "Stripe", askedBy: "Claude.ai" });
    expect(miss).toMatchObject({ found: false, flagged: true });
    const open = await listUnanswered(ctx);
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ question: "What is your preferred first name?", asked_by: "claude", company: "Stripe" });
    await saveFormAnswer(ctx, { question: "What is your preferred first name?", answer: "Alex", answeredBy: "muse" });
    expect(await listUnanswered(ctx)).toEqual([]);
    const again = await matchFormAnswer(ctx, { question: "What is your preferred first name?", askedBy: "grok" });
    expect(again).toMatchObject({ found: true, answer: "Alex" });
    expect(await listUnanswered(ctx)).toEqual([]);
  });

  it("lists, edits, and deletes answers for the owner only", async () => {
    const ctx = ctxFor(db);
    await saveFormAnswer(ctx, { question: "Work authorization", answer: "Yes", company: "Globex", answeredBy: "grok bot" });
    await saveFormAnswer(ctx, { question: "Visa sponsorship", answer: "No", answeredBy: "muse" });
    const found = await listFormAnswers(ctx, { query: "author" });
    expect(found.answers).toHaveLength(1);
    expect(found.answers[0]).toMatchObject({ answered_by: "grok bot", company: "Globex" });
    const id = found.answers[0]!.id;
    await updateFormAnswer(ctx, { id, question: "Work authorization", answer: "US citizen", company: "Globex", answeredBy: "board" });
    expect((await listFormAnswers(ctx, { query: "citizen" })).answers[0]).toMatchObject({ answer: "US citizen", answered_by: "board" });
    await expect(updateFormAnswer(ctx, { id, question: "Portal", answer: "password hunter2", answeredBy: "board" })).rejects.toThrow(/not stored/);
    await deleteFormAnswer(ctx, id);
    expect(await listFormAnswers(ctx, {})).toMatchObject({ total: 1 });
    await seedUser(db, "u2", "other@x.com", "Other");
    const other = await saveFormAnswer(ctxFor(db, "u2"), { question: "Work authorization", answer: "Yes", answeredBy: "muse" });
    await deleteFormAnswer(ctx, other.id);
    expect(await listFormAnswers(ctxFor(db, "u2"), {})).toMatchObject({ total: 1 });
  });

  it("returns sourced Workday and Greenhouse notes, and none for Lever", async () => {
    const ctx = ctxFor(db);
    expect(await readAtsNotes(ctx, { url: "https://boards.greenhouse.io/acme/jobs/1" })).toMatchObject({ ats: "greenhouse", source: "https://www.applyd.app/ats" });
    expect((await readAtsNotes(ctx, { ats: "workday" })).notes).toMatch(/account/i);
    expect(await readAtsNotes(ctx, { ats: "lever" })).toEqual({ ats: "lever", notes: null, source: null });
  });
});

describe("lead funnel", () => {
  it("counts leads by status, source, assistant, and ATS", async () => {
    const ctx = ctxFor(db);
    await logLeads(ctx, [{ company: "Acme", title: "SWE", url: "https://boards.greenhouse.io/acme/jobs/1", source: "gmail", foundBy: "grok" }], { payBarUsd: 125_000, caps: {} });
    const funnel = await claimFunnel(ctx);
    expect(funnel.by_status).toEqual({ found: 1 });
    expect(funnel.by_source).toEqual({ gmail: 1 });
    expect(funnel.by_claimed_by).toEqual({ unclaimed: 1 });
    expect(funnel.by_ats).toEqual({ greenhouse: 1 });
  });
});
