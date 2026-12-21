// Meetup's RSS feeds keep listing canceled events, and a canceled event's page still
// returns HTTP 200, so neither the feed nor a status-code check can tell. The event
// page itself does: it embeds "status":"CANCELLED" and schema.org/EventCancelled.

const MEETUP_EVENT_URL = /^https?:\/\/(?:www\.)?meetup\.com\/[^/]+\/events\/[^/?#]+/i;

/**
 * Normalizes a Meetup event link so blocklist entries match with or without a
 * trailing slash, query string, or "www.".
 * @param {string} link
 * @returns {string}
 */
export function normalizeMeetupLink(link) {
	return String(link || "")
		.trim()
		.replace(/[?#].*$/, "")
		.replace(/\/+$/, "")
		.replace(/^http:\/\//i, "https://")
		.replace(/^https:\/\/meetup\.com/i, "https://www.meetup.com")
		.toLowerCase();
}

/**
 * @param {Object} event
 * @returns {boolean} true for events sourced from a Meetup event page
 */
export function isMeetupEvent(event) {
	return Boolean(event && event.source === "meetup" && MEETUP_EVENT_URL.test(event.link || ""));
}

/**
 * Reads the cancellation state of one Meetup event from its page HTML.
 *
 * Prefers the status attached to this event's own URL, so a canceled event listed
 * elsewhere on the page can't cause a false drop. Falls back to the page-level
 * schema.org eventStatus, then to a bare "status":"CANCELLED".
 *
 * @param {string} html
 * @param {string} link - the event link that was fetched
 * @returns {boolean}
 */
export function pageShowsCanceled(html, link) {
	if (!html) return false;
	const id = String(link || "")
		.replace(/[?#].*$/, "")
		.replace(/\/+$/, "")
		.split("/")
		.pop();
	if (id) {
		const own = new RegExp(
			'"eventUrl":"https?://(?:www\\.)?meetup\\.com/[^"]*/events/' +
				id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") +
				'/?",\\s*"status":"([A-Z_]+)"',
			"i",
		);
		const match = html.match(own);
		if (match) return match[1].toUpperCase() === "CANCELLED";
	}
	if (/schema\.org\/EventCancelled/i.test(html)) return true;
	return /"status":"CANCELLED"/.test(html);
}

async function fetchPage(url, timeoutMs, fetchImpl) {
	const response = await fetchImpl(url, {
		headers: { "User-Agent": "757-community-site" },
		redirect: "follow",
		signal: AbortSignal.timeout(timeoutMs),
	});
	if (!response.ok) {
		throw new Error(`HTTP ${response.status}`);
	}
	return response.text();
}

/**
 * Checks upcoming Meetup events against their live pages and drops canceled ones,
 * plus anything on the manual blocklist.
 *
 * Fails open: if a page can't be fetched (timeout, network error, non-200), the
 * event is kept and the failure is logged.
 *
 * @param {Array<Object>} events
 * @param {Object} [options]
 * @param {Date} [options.now]
 * @param {string[]} [options.blocklist] - Meetup event links to always drop
 * @param {number} [options.concurrency]
 * @param {number} [options.timeoutMs]
 * @param {typeof fetch} [options.fetchImpl]
 * @param {(message: string) => void} [options.log]
 * @returns {Promise<{events: Array<Object>, dropped: Array<Object>, failed: Array<Object>}>}
 */
export async function dropCanceledMeetupEvents(events, options = {}) {
	const {
		now = new Date(),
		blocklist = [],
		concurrency = 4,
		timeoutMs = 10000,
		fetchImpl = fetch,
		log = () => {},
	} = options;

	const blocked = new Set(blocklist.map(normalizeMeetupLink));
	const dropped = [];
	const failed = [];
	const drop = new Set();

	const candidates = [];
	for (const event of events) {
		if (event.link && blocked.has(normalizeMeetupLink(event.link))) {
			drop.add(event);
			dropped.push(event);
			log(`Dropping blocklisted event: "${event.title}" on ${event.date} (${event.link})`);
			continue;
		}
		if (isMeetupEvent(event) && new Date(event.date) >= now) {
			candidates.push(event);
		}
	}

	let next = 0;
	async function worker() {
		while (next < candidates.length) {
			const event = candidates[next++];
			try {
				const html = await fetchPage(event.link, timeoutMs, fetchImpl);
				if (pageShowsCanceled(html, event.link)) {
					drop.add(event);
					dropped.push(event);
					log(`Dropping canceled Meetup event: "${event.title}" on ${event.date} (${event.link})`);
				}
			} catch (error) {
				failed.push(event);
				const reason = error?.name === "TimeoutError" ? `timed out after ${timeoutMs}ms` : error?.message || String(error);
				log(`Could not check Meetup event "${event.title}" (${event.link}): ${reason}. Keeping it.`);
			}
		}
	}
	await Promise.all(
		Array.from({ length: Math.max(1, Math.min(concurrency, candidates.length)) }, worker),
	);

	log(
		`Checked ${candidates.length} upcoming Meetup events: dropped ${dropped.length}, could not check ${failed.length}`,
	);
	return { events: events.filter((event) => !drop.has(event)), dropped, failed };
}
