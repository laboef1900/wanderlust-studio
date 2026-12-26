# Private Statistics — 2026-12-26

Owner approved the new anonymous write boundary and additive schema on 2026-12-26, replacing the early Cloudflare proposal. Single Studio instance, existing trusted immediate Traefik peer only. No external analytics, client IDs, profiles, live feed, heatmaps or goals.

## Boundaries and failure modes

- Default off. Serve a deferred, same-origin `/api/analytics.js` from Fastify, empty while disabled. The Astro shell marks its 404 variant. Only after explicit opt-in may a visible document send a single text JSON beacon to `POST /api/analytics` or `/api/analytics/404`. Only pathname, referrer hostname, utm_source, utm_medium and utm_campaign; restrict referrer policy to origin. Never trust the client to decide server eligibility.
- Owner-approved hybrid revision: the one default-off switch governs both independent measurements. The server may count public HTML delivery without browser consent as specified below. **Detailed** collection requires Allow. Only the decision and its expiry persist locally for six months for either choice. Ignore, dismiss, expired or unreadable storage and missing consent code mean no beacon. Offer withdrawal in the footer. No prompt while disabled or opted out by browser signal.
- On completed public GET responses only, increment a Zurich-day count for a verified release page (canonical path, language, category and optional story key), or one pathless total for public HTML 404s. No new request, client identifier, precise time, individual visit row, query, referrer, device, IP or campaign data in this layer. Never send arbitrary missing paths into these counters. Skip admin/session, non-blog hosts, previews, speculative loads, assets, bots, empty agents and DNT/GPC headers. Bound asynchronous release lookups and buffered cardinality. Batch additive writes outside response handling; at most one flush in flight, no ambiguous retries. Crashes, overload, owner loss and failed writes can lose counts; never delay page delivery or log request metadata. Non-browser traffic can inflate counts; caches can hide requests.
- Keep the new aggregates permanently outside portable backups. Do not backfill server counts from historical detail or add measured views to server totals. Label the two series in Studio and CSV. Coverage is a ratio of measured views to successful server page counts over overlapping dates only, not an acceptance rate or an estimate of unique visitors; the first day can be partial. Keep historical detail identifiable as potentially predating the consent gate.
- Both writes return empty 204 including malformed, oversized (>2048 bytes), rate-limited, disabled, failed or read-only requests. Reject foreign/missing Origin, speculative loads, session cookie, DNT/GPC, empty/bot UA, private/preview paths and invalid fields. Isolate per-client and process limits from login/comments. Never pass IP or UA to SQL, logs or the report. Resolve the client via Fastify's configured trust policy only; use coarse UA categories and optional local GeoLite2 Country MMDB, unknown on failure. Don't enable proxy access logging of personal data.
- Only a live release index is a view. Use its publication manifest to associate story locale and translationKey, not working drafts. Unknown paths on the view route are dropped, not converted to missing hits. Broken links have no visitor IDs: upsert count and last seen for at most 200 distinct paths per Zurich day, including under concurrent submissions. The bound limits forged reports; Origin is not proof of human traffic.
- Daily random 32-byte salt, HMAC-SHA256 over framed IP, UA and site. Retain only today's salt across app restarts, never in CMS dumps. Expire at Europe/Zurich midnight and catch up after downtime, even if disabled. Serialize rollover against writes; never recreate a past salt. Expired events must be aggregated before deletion. Keep today and 89 preceding local days of raw views; retain daily totals, story/language, source, country, device and bounded broken-link sums without visitor hashes permanently. No raw data or salts in content backups. Analytics is local operational data, not part of portable content restores.
- Admin-only `GET /api/statistics?range=7d|30d|12m` and `/api/statistics.csv` (day, server views and 404s, measured views and daily visitors); `POST /settings` boolean `analyticsEnabled`. Ranges include today, comparing with the immediately preceding period. Zero-fill missing days and sum daily distinct visitors, not period uniques. Top stories expand by language. Desk shows seven days. Render strings as text. Disable before rollout, update both policies and rebuild to publish the revised notice before enabling. Roll back by disabling both layers and restoring the previous app and pages; leave the additive counters in place.

## Verification and containment

Check privacy and negative admissions, trusted forwarding, release membership, missing GeoIP, 204 failure isolation, concurrent 404 cap, same-day uniqueness, salt expiry, DST, retry-safe aggregation and pruning, comparisons, translations, admin authorization and UI states. Disable tracking in Statistics to stop collection immediately; revert the app and rebuild static pages if needed. Additive tables can remain in place; no content migration or destructive rollback. Keep cleanup running while disabled. If rolling back the cleanup worker, have the operator expire outstanding salts and raw data before retiring it.

## Suggested privacy text for rollout

Publication is an owner action. Keep the appearance and server-log sections, update the date on publication and review the legal bases for the installation. Do not use the previous blanket opt-out or legitimate-interest statements for the optional measurement.

### Deutsch

**Cookies und Speicher im Browser – ergänzen**

Wenn du die detaillierte Statistik erlaubst oder ablehnst, merkt sich dein Browser deine Wahl für sechs Monate im lokalen Speicher. Gespeichert werden nur die Entscheidung und ihr Ablaufdatum, keine Besucherkennung. Du kannst die Wahl in den «Statistik-Einstellungen» unten auf der Seite ändern oder den Eintrag im Browser löschen.

**Besucherstatistik – ersetzen**

Auf meinem eigenen Server zähle ich pro Tag, wie oft ich eine Seite in der jeweiligen Sprache ausliefere. Für nicht gefundene Seiten (404) zähle ich nur die Gesamtzahl pro Tag, ohne die angefragte Adresse. So sehe ich zum Beispiel, welche Reiseberichte besonders oft gelesen werden. Diese Zähler bleiben dauerhaft gespeichert. Sie enthalten keine einzelnen Besuchseinträge, IP-Adressen oder Besucherkennungen. Sie funktionieren auch ohne JavaScript und wenn du die detaillierte Statistik ablehnst.

Nur wenn du «Erlauben» wählst, sendet dein Browser zusätzliche Angaben an meinen Server: aufgerufene Seite, verweisende Domain und Kampagnenangaben aus dem Link (UTM-Quelle, -Medium und -Kampagne). Ich ermittle ausserdem, soweit möglich, das ungefähre Land, den Gerätetyp, den Browser und das Betriebssystem. Bei fehlerhaften Links speichere ich die angefragte Adresse ohne Abfrageparameter mit der Anzahl der Aufrufe und dem letzten Aufruf, aber ohne Besucherkennung.

Um unterschiedliche Besucherinnen und Besucher innerhalb eines Tages zu zählen, bilde ich aus IP-Adresse, Browserkennung (User-Agent), Website-Adresse und einem täglich wechselnden Zufallswert eine Kennung. Ich speichere die IP-Adresse nicht im Klartext in der Statistik. Der Zufallswert wird täglich gelöscht. Einzelne Besuchseinträge bewahre ich bis zu 90 Kalendertage auf. Zusammengefasste Zahlen und die Übersicht fehlerhafter Links bleiben ohne Besucherkennung gespeichert.

Du kannst die Website ohne Zustimmung nutzen. Wenn du den Hinweis schliesst oder ignorierst, bleibt die detaillierte Statistik aus. Ein Widerruf in den «Statistik-Einstellungen» beendet die weitere detaillierte Erfassung, nicht die einfache Zählung. Er ändert nichts an der Rechtmässigkeit der bisherigen Verarbeitung. Erhält mein Server «Do Not Track» (DNT) oder «Global Privacy Control» (GPC), entfallen beide Messungen. Ich nutze dafür weder Cookies noch externe Analysedienste und erstelle keine persönlichen Besucherprofile. Ich verwende die Daten weder für Werbung noch für websiteübergreifendes Tracking.

**Deine Rechte – Rechtsgrundlagen**

Soweit die DSGVO gilt, stütze ich die detaillierte Statistik auf deine Einwilligung (Art. 6 Abs. 1 Bst. a DSGVO). Für den sicheren Betrieb und, soweit dafür personenbezogene Daten verarbeitet werden, die einfache Reichweitenmessung stütze ich mich auf mein berechtigtes Interesse, die Website zu schützen und die Nutzung meiner Beiträge zu verstehen (Art. 6 Abs. 1 Bst. f DSGVO).

### English

**Cookies and browser storage – add**

If you allow or decline detailed statistics, your browser remembers your choice in local storage for six months. It stores only your decision and its expiry date, not a visitor identifier. You can change your choice in “Statistics preferences” at the bottom of the page or clear the entry in your browser.

**Visitor statistics – replace**

On my own server, I count how often I serve each page in each language per day. For pages not found (404), I count only the daily total, without the requested address. This helps me see which travel stories people read most often. I keep these counts indefinitely. They contain no individual visit records, IP addresses or visitor identifiers. They work without JavaScript and continue if you decline detailed statistics.

Only if you choose “Allow” does your browser send additional information to my server: the page you opened, the referring domain and campaign details in the link (UTM source, medium and campaign). Where possible, I also determine the approximate country, device type, browser and operating system. For broken links I keep the requested address without query parameters, the number of requests and the last time it was requested, without a visitor identifier.

To distinguish visitors within a day, I generate an identifier from the IP address, browser user agent, website origin and a random value that changes daily. I do not store plain IP addresses in the statistics. I delete the random value each day. I keep individual visit records for up to 90 calendar days. I retain aggregate figures and the broken-link report without visitor identifiers.

You can use the website without agreeing. Closing or ignoring the notice leaves detailed statistics off. Withdrawing consent in “Statistics preferences” stops future detailed measurement, not the basic counts. It does not affect the lawfulness of earlier processing. If my server receives Do Not Track (DNT) or Global Privacy Control (GPC), I skip both measurements. I use neither cookies nor external analytics services for this. I do not create personal profiles or use the data for advertising or cross-site tracking.

**Your rights – legal bases**

Where the GDPR applies, I rely on your consent for detailed statistics (Art. 6(1)(a) GDPR). For secure operation and, where personal data is processed, basic audience measurement, I rely on my legitimate interest in protecting the website and understanding how my stories are used (Art. 6(1)(f) GDPR).
