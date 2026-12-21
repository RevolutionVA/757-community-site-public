import { test } from "node:test";
import assert from "node:assert/strict";
import {
	dropCanceledMeetupEvents,
	normalizeMeetupLink,
	pageShowsCanceled,
} from "./lib/canceled-meetup-events.js";

const NOW = new Date("2026-12-21T13:00:00.000Z");

const page = (id, status, { jsonLd = true } = {}) =>
	'<html><script type="application/ld+json">' +
	(jsonLd
		? '{"@type":"Event","eventStatus":"https://schema.org/' +
			(status === "CANCELLED" ? "EventCancelled" : "EventScheduled") +
			'"}'
		: "") +
	'<\/script><script>{"eventUrl":"https://www.meetup.com/757dev/events/' +
	id +
	'/","status":"' +
	status +
	'","eventType":"PHYSICAL"}<\/script></html>';

const ev = (id, date = "2026-12-22T23:00:00.000Z") => ({
	title: "Event " + id,
	link: "https://www.meetup.com/757dev/events/" + id + "/",
	date,
	source: "meetup",
});

function fakeFetch(pages, calls = []) {
	return async (url) => {
		calls.push(url);
		const id = url.replace(/\/$/, "").split("/").pop();
		const entry = pages[id];
		if (entry instanceof Error) throw entry;
		if (typeof entry === "number") return { ok: false, status: entry, text: async () => "" };
		return { ok: true, status: 200, text: async () => entry };
	};
}

test("pageShowsCanceled reads the status of the event's own URL", () => {
	assert.equal(pageShowsCanceled(page("1", "CANCELLED"), "https://www.meetup.com/757dev/events/1/"), true);
	assert.equal(pageShowsCanceled(page("1", "ACTIVE"), "https://www.meetup.com/757dev/events/1/"), false);
	// Own status wins over a canceled event mentioned elsewhere on the page.
	const mixed = page("1", "ACTIVE") + '{"eventUrl":"https://www.meetup.com/757dev/events/9/","status":"CANCELLED"}';
	assert.equal(pageShowsCanceled(mixed, "https://www.meetup.com/757dev/events/1/"), false);
});

test("pageShowsCanceled falls back to schema.org EventCancelled", () => {
	const html = '<script>{"eventStatus":"https://schema.org/EventCancelled"}<\/script>';
	assert.equal(pageShowsCanceled(html, "https://www.meetup.com/757dev/events/1/"), true);
});

test("drops canceled upcoming Meetup events and keeps active ones", async () => {
	const events = [ev("1"), ev("2"), ev("3")];
	const logs = [];
	const result = await dropCanceledMeetupEvents(events, {
		now: NOW,
		fetchImpl: fakeFetch({ 1: page("1", "ACTIVE"), 2: page("2", "CANCELLED"), 3: page("3", "ACTIVE") }),
		log: (m) => logs.push(m),
	});
	assert.deepEqual(result.events.map((e) => e.title), ["Event 1", "Event 3"]);
	assert.equal(result.dropped.length, 1);
	assert.ok(logs.some((m) => m.includes("Dropping canceled Meetup event") && m.includes("events/2/")));
});

test("keeps the event and logs when the fetch fails or returns non-200", async () => {
	const events = [ev("1"), ev("2")];
	const logs = [];
	const result = await dropCanceledMeetupEvents(events, {
		now: NOW,
		fetchImpl: fakeFetch({ 1: new Error("socket hang up"), 2: 503 }),
		log: (m) => logs.push(m),
	});
	assert.equal(result.events.length, 2);
	assert.equal(result.failed.length, 2);
	assert.ok(logs.some((m) => m.includes("socket hang up") && m.includes("Keeping it")));
	assert.ok(logs.some((m) => m.includes("HTTP 503") && m.includes("Keeping it")));
});

test("skips past events, non-Meetup events, and applies the blocklist", async () => {
	const calls = [];
	const past = ev("old", "2026-12-01T23:00:00.000Z");
	const manual = { title: "DevFest", link: "https://hrdevfest.org/", date: "2027-04-23T12:00:00.000Z", source: "manual" };
	const blocked = ev("blocked");
	const result = await dropCanceledMeetupEvents([past, manual, blocked, ev("live")], {
		now: NOW,
		blocklist: ["http://meetup.com/757dev/events/blocked?x=1"],
		fetchImpl: fakeFetch({ live: page("live", "ACTIVE") }, calls),
	});
	assert.deepEqual(calls, ["https://www.meetup.com/757dev/events/live/"]);
	assert.deepEqual(result.events.map((e) => e.title), ["Event old", "DevFest", "Event live"]);
});

test("limits concurrency", async () => {
	let active = 0;
	let max = 0;
	const fetchImpl = async (url) => {
		active++;
		max = Math.max(max, active);
		await new Promise((r) => setTimeout(r, 5));
		active--;
		const id = url.replace(/\/$/, "").split("/").pop();
		return { ok: true, status: 200, text: async () => page(id, "ACTIVE") };
	};
	const events = Array.from({ length: 10 }, (_, i) => ev("e" + i));
	await dropCanceledMeetupEvents(events, { now: NOW, concurrency: 3, fetchImpl });
	assert.ok(max <= 3, "max concurrency was " + max);
});

test("normalizeMeetupLink ignores scheme, www, trailing slash and query", () => {
	assert.equal(
		normalizeMeetupLink("http://meetup.com/757dev/events/123/?utm=x"),
		normalizeMeetupLink("https://www.meetup.com/757dev/events/123"),
	);
});
