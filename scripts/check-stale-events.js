/**
 * Script to check for stale events and create GitHub issues
 * This script identifies events that haven't been updated recently (indicating they may have been deleted)
 * and creates GitHub issues to alert for manual review and deletion.
 */

import fs from 'fs';
import path from 'path';
import https from 'https';
import { fileURLToPath } from 'url';
import { pageShowsCanceled } from './lib/canceled-meetup-events.js';

// Get the directory name using ES modules approach
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Path to the calendar events JSON file
const CALENDAR_FILE_PATH = path.join(__dirname, '..', 'src', 'data', 'calendar-events.json');

// GitHub configuration
const GITHUB_TOKEN = process.env.GITHUB_TOKEN;
const GITHUB_REPO = process.env.GITHUB_REPOSITORY || 'your-org/757-community-site-public';

// Configuration
const STALE_THRESHOLD_HOURS = 48; // Consider events stale if not updated in the last 48 hours
const MAX_FUTURE_DAYS = 180;      // Skip events more than ~6 months out — Meetup RSS feeds
                                  // typically only carry near-term events, so distant events
                                  // naturally fall off the feed without being cancelled.

// Meetup RSS feeds are truncated by item count (currently 10 per group), not by date.
// A group with a busy schedule therefore drops still-valid near-term events off the end
// of its feed, which MAX_FUTURE_DAYS cannot catch. Absence from the feed is only a hint,
// so before filing an issue we ask the source directly: Meetup serves a hard 404 for
// deleted events and 200 for live ones.
const DELETED_STATUS_CODES = new Set([404, 410]);

/**
 * Makes an HTTPS request
 * @param {string} url - The URL to request
 * @param {Object} options - Request options
 * @param {string} data - Request body data
 * @returns {Promise<Object>} - Response data
 */
function makeRequest(url, options = {}, data = null) {
  return new Promise((resolve, reject) => {
    const req = https.request(url, options, (res) => {
      let responseData = '';
      
      res.on('data', (chunk) => {
        responseData += chunk;
      });
      
      res.on('end', () => {
        try {
          const parsedData = JSON.parse(responseData);
          resolve(parsedData);
        } catch (error) {
          resolve({ status: res.statusCode, data: responseData });
        }
      });
    });
    
    req.on('error', (error) => {
      reject(error);
    });
    
    if (data) {
      req.write(data);
    }
    
    req.end();
  });
}

/**
 * Asks the source whether an event has actually been deleted or canceled.
 *
 * Uses GET so the page body can be read: a canceled Meetup event still returns
 * 200, but its page says "status":"CANCELLED" / schema.org/EventCancelled.
 * Otherwise only a hard 404/410 counts as deleted. Anything else — a timeout, a network error,
 * an unexpected status — resolves to "not deleted" so that a flaky check misses an
 * issue rather than reporting a live event as cancelled.
 *
 * This assumes Meetup serves 404 for deleted events rather than redirecting or serving
 * a 200 "not found" page. That holds today (verified against deleted events), but if it
 * ever changes this step would quietly stop confirming anything, so the status code is
 * returned and logged rather than collapsed into a bare boolean.
 *
 * @param {string} url - The event URL to check
 * @returns {Promise<{deleted: boolean, status: number|null, reason: string}>} - status is
 *   null when no response arrived (timeout, network error, malformed URL)
 */
function checkEventAtSource(url) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (!settled) {
        settled = true;
        resolve(value);
      }
    };

    try {
      const req = https.request(
        url,
        {
          method: 'GET',
          headers: { 'User-Agent': '757-community-site' },
          timeout: 10000,
        },
        (res) => {
          const status = res.statusCode;
          let body = '';
          res.setEncoding('utf8');
          // Swallow stream errors: 'error' is always async, so it can never change
          // the value resolved below. This listener exists purely so a socket
          // failure can't throw as an unhandled 'error' event.
          res.on('error', () => {});
          res.on('data', (chunk) => {
            body += chunk;
          });
          res.on('end', () => {
            const canceled = status === 200 && pageShowsCanceled(body, url);
            finish({
              deleted: DELETED_STATUS_CODES.has(status) || canceled,
              status,
              reason: canceled ? `HTTP ${status}, page says canceled` : `HTTP ${status}`,
            });
          });
        }
      );

      req.on('timeout', () => {
        req.destroy();
        finish({ deleted: false, status: null, reason: 'timeout' });
      });
      req.on('error', (error) =>
        finish({ deleted: false, status: null, reason: `request error: ${error.message}` })
      );
      req.end();
    } catch (error) {
      finish({ deleted: false, status: null, reason: `request threw: ${error.message}` });
    }
  });
}

/**
 * Gets existing GitHub issues to avoid creating duplicates
 * @returns {Promise<Array>} - Array of existing issues
 */
async function getExistingIssues() {
  try {
    console.log('Fetching existing GitHub issues...');
    
    const url = `https://api.github.com/repos/${GITHUB_REPO}/issues?labels=stale-event&state=open`;
    const options = {
      method: 'GET',
      headers: {
        'Authorization': `token ${GITHUB_TOKEN}`,
        'User-Agent': '757-community-site',
        'Accept': 'application/vnd.github.v3+json'
      }
    };
    
    const response = await makeRequest(url, options);
    
    if (Array.isArray(response)) {
      console.log(`Found ${response.length} existing stale event issues`);
      return response;
    } else {
      console.warn('Unexpected response format when fetching issues:', response);
      return [];
    }
  } catch (error) {
    console.error('Error fetching existing issues:', error.message);
    return [];
  }
}

/**
 * Creates a GitHub issue for a stale event
 * @param {Object} event - The stale event
 * @returns {Promise<Object>} - Created issue data
 */
async function createStaleEventIssue(event) {
  try {
    const title = `🗑️ Review stale event: ${event.title}`;
    const body = `## Stale Event Detected

**Event:** ${event.title}
**Group:** ${event.group}
**Date:** ${new Date(event.date).toLocaleDateString('en-US', { 
  weekday: 'long', 
  year: 'numeric', 
  month: 'long', 
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit'
})}
**Link:** ${event.link}
**Last Updated:** ${new Date(event.updatedDate).toLocaleDateString('en-US', { 
  weekday: 'long', 
  year: 'numeric', 
  month: 'long', 
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit'
})}

### Description
${event.description ? event.description.substring(0, 500) + (event.description.length > 500 ? '...' : '') : 'No description available'}

---

**This event hasn't been updated in the last ${STALE_THRESHOLD_HOURS} hours, and the source returned "not found" when asked for it directly — it appears to have been cancelled or deleted.**

### Action Required
- [ ] Confirm the event is gone at the source
- [ ] If cancelled/deleted, remove it from \`src/data/calendar-events.json\`
- [ ] If still valid, investigate why it's not being updated

### Event Data
\`\`\`json
${JSON.stringify(event, null, 2)}
\`\`\``;

    const issueData = {
      title,
      body,
      labels: ['stale-event', 'needs-review']
    };

    const url = `https://api.github.com/repos/${GITHUB_REPO}/issues`;
    const options = {
      method: 'POST',
      headers: {
        'Authorization': `token ${GITHUB_TOKEN}`,
        'User-Agent': '757-community-site',
        'Accept': 'application/vnd.github.v3+json',
        'Content-Type': 'application/json'
      }
    };

    console.log(`Creating issue for stale event: ${event.title}`);
    const response = await makeRequest(url, options, JSON.stringify(issueData));
    
    if (response.id) {
      console.log(`✅ Created issue #${response.number}: ${response.title}`);
      return response;
    } else {
      console.error('❌ Failed to create issue:', response);
      return null;
    }
  } catch (error) {
    console.error(`Error creating issue for event ${event.title}:`, error.message);
    return null;
  }
}

/**
 * Checks for stale events and creates issues
 */
async function checkStaleEvents() {
  try {
    console.log('Starting stale event check...');
    
    if (!GITHUB_TOKEN) {
      console.log('No GitHub token provided, skipping stale event check');
      return;
    }
    
    // Read the calendar events
    if (!fs.existsSync(CALENDAR_FILE_PATH)) {
      console.log('Calendar events file not found, skipping stale event check');
      return;
    }
    
    const eventsData = await fs.promises.readFile(CALENDAR_FILE_PATH, 'utf8');
    const events = JSON.parse(eventsData);
    
    console.log(`Checking ${events.length} events for staleness...`);
    
    // Calculate the stale threshold and the future-event cutoff
    const now = new Date();
    const staleThreshold = new Date(now.getTime() - (STALE_THRESHOLD_HOURS * 60 * 60 * 1000));
    const futureCutoff = new Date(now.getTime() + (MAX_FUTURE_DAYS * 24 * 60 * 60 * 1000));

    console.log(`Events last updated before ${staleThreshold.toISOString()} will be considered stale`);
    console.log(`Skipping events scheduled after ${futureCutoff.toISOString()} (more than ${MAX_FUTURE_DAYS} days out)`);

    // Find stale events
    const staleEvents = events.filter(event => {
      // Only check Meetup events for staleness
      if (event.source !== 'meetup') {
        return false;
      }

      // Skip events that have already happened — no point flagging the past
      if (event.date) {
        const eventDate = new Date(event.date);
        if (eventDate < now) {
          return false;
        }
        // Skip events too far in the future
        if (eventDate > futureCutoff) {
          return false;
        }
      }

      if (!event.updatedDate) {
        // Events without updatedDate are considered stale
        return true;
      }

      const updatedDate = new Date(event.updatedDate);
      return updatedDate < staleThreshold;
    });

    console.log(`Found ${staleEvents.length} stale events`);

    // Dedupe within this run by title — recurring events (e.g. "Geeks at a Bar"
    // happy hour) appear in calendar-events.json once per occurrence, so without
    // this we'd file one issue per occurrence on every run.
    const seenInRun = new Set();
    const dedupedStaleEvents = staleEvents.filter(event => {
      if (seenInRun.has(event.title)) {
        return false;
      }
      seenInRun.add(event.title);
      return true;
    });

    if (dedupedStaleEvents.length < staleEvents.length) {
      console.log(`Deduped to ${dedupedStaleEvents.length} unique stale events (collapsed ${staleEvents.length - dedupedStaleEvents.length} recurring duplicates)`);
    }

    if (dedupedStaleEvents.length === 0) {
      console.log('No stale events found, no issues to create');
      return;
    }

    // Get existing issues to avoid duplicates across runs. This happens before the
    // source confirmation below so that an event which already has an open issue
    // doesn't get re-checked against Meetup on every scheduled run — the issue
    // wouldn't be filed twice either way, so the request would be pure waste.
    const existingIssues = await getExistingIssues();
    const existingEventTitles = new Set(
      existingIssues.map(issue =>
        issue.title.replace('🗑️ Review stale event: ', '')
      )
    );

    const unreportedStaleEvents = dedupedStaleEvents.filter(event => {
      if (existingEventTitles.has(event.title)) {
        console.log(`⏭️ Skipping ${event.title} - issue already exists`);
        return false;
      }
      return true;
    });

    if (unreportedStaleEvents.length === 0) {
      console.log('All stale candidates already have open issues, nothing to do');
      return;
    }

    // Falling out of the RSS feed is only a hint. Confirm each candidate against the
    // source so that events truncated off the end of a busy feed aren't reported as
    // cancelled. Events with no link can't be confirmed, so they pass through.
    console.log(`Confirming ${unreportedStaleEvents.length} stale candidates against the source...`);
    const confirmedStaleEvents = [];
    for (const event of unreportedStaleEvents) {
      if (!event.link) {
        console.log(`❓ ${event.title} - no link to verify, flagging for review`);
        confirmedStaleEvents.push(event);
        continue;
      }

      const { deleted, reason } = await checkEventAtSource(event.link);
      if (deleted) {
        console.log(`🗑️ ${event.title} - confirmed deleted at source (${reason})`);
        confirmedStaleEvents.push(event);
      } else {
        console.log(`✅ ${event.title} - still at source (${reason}), not stale (likely truncated off the RSS feed)`);
      }

      // Be polite to Meetup between checks
      await new Promise(resolve => setTimeout(resolve, 500));
    }

    if (confirmedStaleEvents.length === 0) {
      console.log('No stale events confirmed at the source, no issues to create');
      return;
    }

    // Create issues for the confirmed stale events
    let issuesCreated = 0;
    for (const event of confirmedStaleEvents) {
      const issue = await createStaleEventIssue(event);
      if (issue) {
        issuesCreated++;
      }

      // Rate limiting - wait 1 second between issue creation
      if (issuesCreated < confirmedStaleEvents.length) {
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
    }

    console.log(`✅ Stale event check completed. Created ${issuesCreated} new issues.`);
    
  } catch (error) {
    console.error('Error in stale event check:', error.message);
    if (error.stack) {
      console.error('Stack trace:', error.stack);
    }
    process.exit(1);
  }
}

// Run the check
console.log('Starting stale event detection...');
checkStaleEvents()
  .then(() => {
    console.log('Stale event check completed successfully');
    process.exit(0);
  })
  .catch(error => {
    console.error('Stale event check failed:', error.message);
    process.exit(1);
  }); 