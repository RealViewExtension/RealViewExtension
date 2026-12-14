/*
 * RealView - runs in the page's own JavaScript context (MAIN world).
 *
 * YouTube Studio reports the metric EXTERNAL_VIEWS, which since the 2025 change
 * counts a view the moment playback starts. The older 30-second definition
 * survives under the metric name ENGAGED_VIEWS. RealView puts the old number
 * back in front, everywhere Studio shows a view count.
 *
 * Studio's surfaces need three different techniques, because they expose the
 * metric to the client to different degrees:
 *
 *   yta_web/get_cards  The request carries the card's metric list, so asking
 *                      for ENGAGED_VIEWS is enough and the server does the
 *                      work. Its realtime card ignores that and is substituted.
 *   yta_web/join       The request carries an explicit query, so the metric is
 *                      swapped on the way out and renamed back on the way in,
 *                      leaving the caller's own bookkeeping intact.
 *   yta_web/get_screen The request carries no metric at all and the server
 *   creator/*_videos   always answers with raw views, so the response is held,
 *                      the engaged equivalent of each figure is fetched from
 *                      join, and the numbers are substituted.
 *   browse             The Insights overview, requested with fetch and sent
 *                      ready to draw: figures as text, charts as points. Each
 *                      card is rebuilt whole from figures fetched from join.
 *
 * Nothing is ever relabelled unless its numbers really changed: if a query
 * fails or times out, the original response is passed through untouched.
 */
(function () {
  'use strict';

  if (window.__realViewInstalled) return;
  window.__realViewInstalled = true;

  var SOURCE_METRIC = 'EXTERNAL_VIEWS';
  var TARGET_METRIC = 'ENGAGED_VIEWS';

  var SCREEN_PATH = '/youtubei/v1/yta_web/get_screen';
  var CARDS_PATH = '/youtubei/v1/yta_web/get_cards';
  var JOIN_PATH = '/youtubei/v1/yta_web/join';
  // The channel dashboard asks for its figures the same way a join query does:
  // the request names the metric, so it can simply be asked for a different one.
  var DASHBOARD_PATH = '/youtubei/v1/creator/get_channel_dashboard';
  var VIDEO_LIST_PATHS = ['/youtubei/v1/creator/list_creator_videos', '/youtubei/v1/creator/get_creator_videos'];

  var DAY_MS = 86400000;
  var HOUR_MS = 3600000;

  // A query that has not answered by this point is abandoned and the original
  // response is delivered, so a slow or unreachable backend can never leave a
  // Studio screen spinning.
  // How long a screen may spend on queries in total, retries included. A batch
  // that fails fast leaves room to try again; one that hangs does not. A screen
  // asking about a dozen tables is given more room than one asking about two.
  var QUERY_BUDGET_BASE_MS = 5000;
  var QUERY_BUDGET_PER_QUERY_MS = 250;
  var QUERY_BUDGET_CAP_MS = 10000;

  function queryBudget(count) {
    return Math.min(QUERY_BUDGET_CAP_MS, QUERY_BUDGET_BASE_MS + count * QUERY_BUDGET_PER_QUERY_MS);
  }
  // The backstop for the whole conversion, not just one query.
  var WATCHDOG_MS = 15000;
  // After this many faults of the extension's own making, it stops taking part
  // for the rest of the page. A systematic problem then costs the engaged
  // figures rather than the screen.
  var FAULT_LIMIT = 2;
  var CACHE_TTL_MS = 60000;
  // How long the last answer a question really got goes on being served once a
  // later one fails. Past this the query answers with nothing and its surface
  // falls back to the raw figures, labelled as raw.
  var LAST_GOOD_TTL_MS = 15 * 60 * 1000;
  // When a failed query is asked again, measured from each failure in turn.
  var RETRY_DELAYS_MS = [5000, 15000, 60000];

  // Native handles are taken at document_start, before Studio's own code runs,
  // so the proxy can issue real requests without re-entering its own patch.
  var nativeOpen = XMLHttpRequest.prototype.open;
  var nativeSend = XMLHttpRequest.prototype.send;
  var nativeSetRequestHeader = XMLHttpRequest.prototype.setRequestHeader;
  var nativeAbort = XMLHttpRequest.prototype.abort;
  var nativeGetAllResponseHeaders = XMLHttpRequest.prototype.getAllResponseHeaders;
  var nativeGetResponseHeader = XMLHttpRequest.prototype.getResponseHeader;

  function enabled() {
    return document.documentElement.getAttribute('data-realview-rewrite') !== 'off';
  }

  // Temporary diagnostic switch: a comma separated list of surfaces to leave
  // alone, so a misbehaving one can be isolated without rebuilding.
  function skipped(name) {
    var list = document.documentElement.getAttribute('data-realview-skip') || '';
    return list.split(',').indexOf(name) !== -1;
  }

  function debugEnabled() {
    return document.documentElement.getAttribute('data-realview-debug') === 'on';
  }

  function log() {
    if (!debugEnabled()) return;
    console.log.apply(console, ['[RealView]'].concat(Array.prototype.slice.call(arguments)));
  }

  // Surfaces whose labels Studio writes itself rather than deriving from the
  // metric are relabelled by the companion content script, but only once this
  // flag says their numbers were really replaced.
  function markConverted(name) {
    if (document.documentElement.getAttribute('data-realview-converted-' + name) === 'no') return;
    document.documentElement.setAttribute('data-realview-converted-' + name, 'yes');
  }

  // A card can arrive after the screen it belongs to, so a later response that
  // leaves figures raw has to be able to withdraw the verdict of an earlier one.
  function markUnconverted(name) {
    document.documentElement.setAttribute('data-realview-converted-' + name, 'no');
  }

  /* ------------------------------------------------------------ date ids */

  // The analytics API addresses days as YYYYMMDD integers in the channel's own
  // time zone, which Studio sends as an offset in seconds.
  function toDateId(ms, offsetSecs) {
    var d = new Date(ms + offsetSecs * 1000);
    return d.getUTCFullYear() * 10000 + (d.getUTCMonth() + 1) * 100 + d.getUTCDate();
  }

  function dateIdToMs(id) {
    var year = Math.floor(id / 10000);
    var month = Math.floor((id % 10000) / 100);
    var day = id % 100;
    return Date.UTC(year, month - 1, day);
  }

  function dayRange(startMs, endMs, offsetSecs) {
    return {
      kind: 'days',
      startMs: startMs,
      endMs: endMs,
      inclusiveStart: toDateId(startMs, offsetSecs),
      exclusiveEnd: toDateId(endMs, offsetSecs)
    };
  }

  function seriesRange(datums, offsetSecs) {
    if (!datums || datums.length === 0) return null;
    return dayRange(datums[0].x, datums[datums.length - 1].x + DAY_MS, offsetSecs);
  }

  function previousRange(range, offsetSecs) {
    var span = range.endMs - range.startMs;
    return dayRange(range.startMs - span, range.startMs, offsetSecs);
  }

  // Studio names the selected period in the request, so the engaged figures for
  // a screen can be fetched at the same time as the screen itself rather than
  // after it. The guess is checked against the response and redone if wrong.
  var PERIOD_DAYS = {
    ANALYTICS_TIME_PERIOD_TYPE_DAY: 1,
    ANALYTICS_TIME_PERIOD_TYPE_WEEK: 7,
    ANALYTICS_TIME_PERIOD_TYPE_TWO_WEEKS: 14,
    ANALYTICS_TIME_PERIOD_TYPE_FOUR_WEEKS: 28,
    ANALYTICS_TIME_PERIOD_TYPE_MONTH: 28,
    ANALYTICS_TIME_PERIOD_TYPE_NINETY_DAYS: 90,
    ANALYTICS_TIME_PERIOD_TYPE_THREE_MONTHS: 90,
    ANALYTICS_TIME_PERIOD_TYPE_YEAR: 365,
    ANALYTICS_TIME_PERIOD_TYPE_TWELVE_MONTHS: 365
  };

  function periodRange(timePeriod, offsetSecs) {
    if (!timePeriod) return null;
    var days = PERIOD_DAYS[timePeriod.timePeriodType];
    if (!days) return null;
    // Analytics runs a day behind, so the window ends at the start of today.
    var now = Date.now();
    var todayStart = Math.floor((now + offsetSecs * 1000) / DAY_MS) * DAY_MS - offsetSecs * 1000;
    return dayRange(todayStart - days * DAY_MS, todayStart, offsetSecs);
  }

  function lifetimeRange() {
    return { kind: 'days', inclusiveStart: 20050101, exclusiveEnd: toDateId(Date.now() + DAY_MS, 0) };
  }

  function startOfToday(offsetSecs) {
    return Math.floor((Date.now() + offsetSecs * 1000) / DAY_MS) * DAY_MS - offsetSecs * 1000;
  }

  function sameRange(a, b) {
    return !!a && !!b && a.inclusiveStart === b.inclusiveStart && a.exclusiveEnd === b.exclusiveEnd;
  }

  /* ------------------------------------------------------- join querying */

  function buildQuery(options) {
    var restricts = options.restricts.slice();
    var query = {
      dimensions: options.dimensions || [],
      metrics: [{ type: options.metric || TARGET_METRIC }],
      restricts: restricts,
      orders: options.orders || [],
      timeRange: options.range.kind === 'hours'
        ? { unixTimeRange: { inclusiveStart: String(Math.floor(options.range.startMs / 1000)), exclusiveEnd: String(Math.floor(options.range.endMs / 1000)) } }
        : { dateIdRange: { inclusiveStart: options.range.inclusiveStart, exclusiveEnd: options.range.exclusiveEnd } },
      currency: options.currency || 'USD',
      returnDataInNewFormat: true,
      limitedToBatchedData: false
    };
    if (options.limit) query.limit = { pageSize: options.limit, pageOffset: 0 };
    return query;
  }

  // The entity a screen is scoped to decides what the query must be filtered
  // by: a channel restricts on USER, a single video on VIDEO.
  // Studio publishes the channel being worked on, which a video or playlist
  // screen does not otherwise mention.
  function currentChannelId() {
    try {
      if (window.ytcfg && typeof window.ytcfg.get === 'function') {
        var id = window.ytcfg.get('CHANNEL_ID');
        if (id) return id;
      }
      if (window.ytcfg && window.ytcfg.data_ && window.ytcfg.data_.CHANNEL_ID) return window.ytcfg.data_.CHANNEL_ID;
    } catch (e) { /* not available on this page */ }
    var match = location.pathname.match(/\/channel\/([^/]+)/);
    return match ? match[1] : null;
  }

  function entityRestricts(entity) {
    if (!entity) return null;
    if (entity.channelId) return [{ dimension: { type: 'USER' }, inValues: [entity.channelId] }];

    // A video or playlist is restricted by the channel as well. The server
    // rejects some queries that name only the entity.
    var channelId = currentChannelId();
    var owner = channelId ? [{ dimension: { type: 'USER' }, inValues: [channelId] }] : [];
    if (entity.videoId) return owner.concat([{ dimension: { type: 'VIDEO' }, inValues: [entity.videoId] }]);
    if (entity.playlistId) return owner.concat([{ dimension: { type: 'PLAYLIST' }, inValues: [entity.playlistId] }]);
    return null;
  }

  var faults = 0;

  function fault(reason) {
    faults++;
    log('fault', faults, 'of', FAULT_LIMIT, '-', reason);
    if (faults >= FAULT_LIMIT) {
      log('standing down for the rest of this page; Studio will serve its own figures');
      cancelRetries();
    }
  }

  function standingDown() {
    return faults >= FAULT_LIMIT;
  }

  var cache = new Map();

  function cacheKey(node) {
    return JSON.stringify(node.value.query);
  }

  function cacheGet(key) {
    var hit = cache.get(key);
    if (!hit) return null;
    if (Date.now() - hit.at > CACHE_TTL_MS) { cache.delete(key); return null; }
    return hit.promise;
  }

  // Setting a key it already holds leaves that key where it first went in, so
  // the question asked most often would be the first one evicted. It is dropped
  // and put back instead, which moves it to the end of the queue.
  function cacheSet(key, promise) {
    cache.delete(key);
    cache.set(key, { at: Date.now(), promise: promise });
    if (cache.size > 200) cache.delete(cache.keys().next().value);
  }

  // A failure must not be remembered as an answer. The entry holds a promise
  // that resolved to nothing, so every request for the next minute would be
  // handed that refusal without anyone asking the server again. It is dropped
  // instead, and only if it is still the same attempt that failed.
  function cacheDrop(key, promise) {
    var hit = cache.get(key);
    if (hit && hit.promise === promise) cache.delete(key);
  }

  // The figures each question was last really answered with. A query that
  // fails is answered from these rather than leaving its surface raw: a stale
  // engaged figure is still an engaged figure, and a quarter of an hour of one
  // is better than a card quietly going back to counting views the new way.
  var lastGood = new Map();

  function lastGoodSet(key, table) {
    lastGood.delete(key);
    lastGood.set(key, { at: Date.now(), table: table });
    if (lastGood.size > 200) lastGood.delete(lastGood.keys().next().value);
  }

  function lastGoodGet(key) {
    var hit = lastGood.get(key);
    if (!hit) return null;
    if (Date.now() - hit.at > LAST_GOOD_TTL_MS) { lastGood.delete(key); return null; }
    return hit;
  }

  // Ages are logged the way a person would say them.
  function describeAge(ms) {
    var seconds = Math.round(ms / 1000);
    return seconds < 90 ? seconds + 's' : Math.round(seconds / 60) + 'min';
  }

  // A query that came to nothing is asked again in the background, so the
  // answer is waiting the next time Studio asks the same thing rather than
  // being fetched while a screen waits on it. A retry never touches the page
  // and never answers anybody: whoever asked has already had its answer.
  var retries = new Map();
  // A page that keeps failing different questions must not end up holding a
  // timer for every one of them. Past this many chains the newest question
  // simply goes without one; the chains already running finish as they are.
  var RETRY_CHAIN_LIMIT = 50;
  var retryCapReported = false;

  function cancelRetry(key) {
    var chain = retries.get(key);
    if (!chain) return;
    clearTimeout(chain.timer);
    retries.delete(key);
  }

  function cancelRetries() {
    retries.forEach(function (chain) { clearTimeout(chain.timer); });
    retries.clear();
  }

  function scheduleRetry(ctx, node, attempt) {
    var key = cacheKey(node);
    // Standing down means sending nothing at all, in the background as much as
    // in front of a waiting screen.
    if (standingDown()) { cancelRetry(key); return; }
    // Three goes and then the question is left alone until something asks it.
    if (attempt >= RETRY_DELAYS_MS.length) { retries.delete(key); return; }
    // One chain per question: a second failure of the same query joins the one
    // already running rather than starting a competing one.
    if (attempt === 0 && retries.has(key)) return;
    if (attempt === 0 && retries.size >= RETRY_CHAIN_LIMIT) {
      if (!retryCapReported) {
        retryCapReported = true;
        log('already retrying', retries.size, 'questions; further ones are left alone');
      }
      return;
    }

    var timer = setTimeout(function () {
      retries.delete(key);
      // A minute is long enough for the page to have changed its mind: the
      // popup may have turned the extension off, or a fault may have stood it
      // down, since this was scheduled. Either way nothing is sent.
      if (!enabled() || standingDown()) return;
      // Asked quietly: nobody is waiting on the answer, so failing again must
      // not count towards standing the extension down.
      runQueries(ctx, [node], { quiet: true, attempt: attempt }).catch(function () {});
    }, RETRY_DELAYS_MS[attempt]);

    cancelRetry(key);
    retries.set(key, { timer: timer });
  }

  function parseResultTable(node) {
    var table = node && node.value && (node.value.resultTable || node.value);
    if (!table || !table.metricColumns || !table.metricColumns.length) return null;
    var column = table.metricColumns[0];
    var values = (column.counts && column.counts.values) || column.values || [];
    var dimension = table.dimensionColumns && table.dimensionColumns[0];
    // A dimension arrives as text for entities, as date ids for a daily series
    // and as timestamps for an hourly one. Rows only cover buckets that have
    // data, so results are matched by label rather than by position.
    var labels = dimension ? columnLabels(dimension) : null;

    var columns = (table.dimensionColumns || []).map(function (each) {
      return { type: each.dimension && each.dimension.type, labels: columnLabels(each) || [] };
    });

    return { values: values, labels: labels, columns: columns };
  }

  // Sends every query a surface needs as one request, and remembers each one by
  // the question it asks rather than by the name the caller gave it. A query
  // asked for twice - by the guess made ahead of a screen and again by the
  // screen itself - is therefore only ever sent once, and a guess that turns
  // out not to match simply goes unused.
  function runQueries(ctx, nodes, options) {
    options = options || {};
    var pending = [];
    var waits = [];

    // Answers one question: from the batch if it can, and from the figures the
    // same question was last really answered with if it cannot. The caller
    // cannot tell the two apart - it is handed a table either way - so every
    // surface gets the fallback for nothing. A caller that remembers its own
    // answers whole - the ranking - asks for none of this: it wants a plain
    // no rather than one stale table among nine fresh ones.
    function settle(node, key, promise, fresh) {
      return promise.then(function (table) {
        if (table) {
          if (fresh && !options.noFallback) lastGoodSet(key, table);
          return { key: node.key, table: table };
        }
        cacheDrop(key, promise);
        if (options.noFallback) return { key: node.key, table: null };
        var kept = lastGoodGet(key);
        if (!kept) return { key: node.key, table: null };
        log('a query failed; answering it with figures from', describeAge(Date.now() - kept.at), 'ago');
        return { key: node.key, table: kept.table };
      });
    }

    nodes.forEach(function (node) {
      var key = cacheKey(node);
      // A request of its own is about to make a real attempt, which is all the
      // background chain was waiting to do.
      if (!options.quiet) cancelRetry(key);
      var hit = cacheGet(key);
      if (hit) {
        waits.push(settle(node, key, hit, false));
        return;
      }
      var resolve;
      var promise = new Promise(function (r) { resolve = r; });
      cacheSet(key, promise);
      pending.push({ node: node, resolve: resolve });
      waits.push(settle(node, key, promise, true));
    });

    // Standing down means the extension sends nothing of its own, so the
    // questions go unasked and are answered from memory or not at all.
    if (pending.length && standingDown()) {
      log('standing down: answering', pending.length, 'queries without sending any');
      pending.forEach(function (item) { item.resolve(null); });
    } else if (pending.length) {
      // A caller partway through a budget of its own - the ranking, on its
      // second round of queries - says how much of it is left rather than
      // starting a fresh one that would outlast its watchdog.
      var budget = options.budgetMs === undefined ? queryBudget(pending.length) : options.budgetMs;
      sendBatch(ctx, pending, 0, Date.now() + budget, options);
    }

    return Promise.all(waits).then(function (answers) {
      var results = {};
      answers.forEach(function (answer) {
        if (answer.table) results[answer.key] = answer.table;
      });
      return results;
    });
  }

  // A query the server will not accept fails the whole request it travels in,
  // so when a batch comes back with anything missing the stragglers are asked
  // for again one at a time. One unsupported query then costs only itself.
  function sendBatch(ctx, pending, stage, until, options) {
    options = options || {};
    var settled = false;
    function finish(byKey) {
      if (settled) return;
      settled = true;

      var missing = pending.filter(function (item) { return !byKey || !byKey[item.node.key]; });
      var answered = pending.filter(function (item) { return byKey && byKey[item.node.key]; });
      answered.forEach(function (item) { item.resolve(byKey[item.node.key]); });

      if (!missing.length) return;

      // This very batch may have been what stood the extension down. Standing
      // down means sending nothing of its own, and asking the stragglers again
      // - together or one at a time - would be a fresh request per query at
      // exactly the moment it promised to stop. They go unanswered instead,
      // and nothing is scheduled behind them either.
      if (standingDown()) {
        log('standing down: leaving', missing.length, 'queries unanswered rather than asking again');
        missing.forEach(function (item) { item.resolve(null); });
        return;
      }

      // First the stragglers go out together, in case the batch simply did not
      // arrive. Only then are they split up, which is what finds the single
      // query the server will not accept.
      var timeLeft = until - Date.now() > 500;
      if (timeLeft && stage === 0 && missing.length < pending.length) {
        log('retrying', missing.length, 'queries together');
        sendBatch(ctx, missing, 1, until, options);
        return;
      }
      if (timeLeft && stage < 2 && missing.length > 1) {
        log('retrying', missing.length, 'queries on their own');
        missing.forEach(function (item) { sendBatch(ctx, [item], 2, until, options); });
        return;
      }
      missing.forEach(function (item) {
        item.resolve(null);
        // Failing is not the end of the matter: the question is asked again in
        // the background, on its own schedule, so the next load finds it
        // answered rather than asking from scratch.
        scheduleRetry(ctx, item.node, options.attempt === undefined ? 0 : options.attempt + 1);
      });
    }

    var remaining = Math.max(500, until - Date.now());
    var timer = setTimeout(function () {
      // Being slow is not the same as being broken: the figures are simply not
      // ready, and the screen is served as Studio sent it.
      log('gave up waiting on', pending.length, 'queries');
      finish(null);
    }, remaining);

    var body = {
      nodes: pending.map(function (item) { return item.node; }),
      connectors: [],
      allowFailureResultNodes: true,
      context: ctx.context,
      trackingLabel: 'realview'
    };

    var xhr = new XMLHttpRequest();
    nativeOpen.call(xhr, 'POST', location.origin + JOIN_PATH + '?alt=json', true);
    Object.keys(ctx.headers).forEach(function (name) {
      try { nativeSetRequestHeader.call(xhr, name, ctx.headers[name]); } catch (e) { /* forbidden header */ }
    });
    xhr.withCredentials = true;
    xhr.onload = function () {
      clearTimeout(timer);
      var byKey = {};
      if (xhr.status === 200) {
        try {
          var parsed = JSON.parse(xhr.responseText);
          var answered = parsed.results || parsed.nodes || [];
          answered.forEach(function (node) {
            var table = parseResultTable(node);
            if (table) byKey[node.key] = table;
          });
        } catch (e) { log('could not read the query response', e); }
      } else if (options.quiet) {
        log('a retried query returned status', xhr.status);
      } else {
        fault('query returned status ' + xhr.status);
      }
      finish(byKey);
    };
    xhr.onerror = function () { clearTimeout(timer); if (!options.quiet) fault('query failed'); finish(null); };
    nativeSend.call(xhr, JSON.stringify(body));
  }

  /* ---------------------------------------------------- target discovery */

  // Three shapes report views: a key metric tab with a headline total and daily
  // series, a result table with one column per metric, and the sentence printed
  // above the cards.
  function collectTargets(payload) {
    var headline = [];
    var tables = [];
    var headers = [];
    var entities = [];
    var rankings = [];

    // The realtime card covers the last 48 hours rather than the screen's
    // period, and the video table inside it covers those same hours, so a table
    // is tagged with the card it belongs to. The card's name is not relied on
    // alone: each table also remembers the path that led to it and how far down
    // that path its card began, so that afterwards it can be matched with the
    // timestamp chart nearest to it, and a chart in the same card makes the
    // table realtime whatever the card is called.
    var chains = [];
    var stack = [];
    function walk(node, depth, realtime, contentType, cardIndex) {
      if (depth > 14 || node === null || typeof node !== 'object') return;
      stack.push(node);
      if (Array.isArray(node)) {
        for (var i = 0; i < node.length; i++) walk(node[i], depth + 1, realtime, contentType, cardIndex);
        stack.pop();
        return;
      }

      // A card can repeat the same breakdown for each kind of content, one
      // table per tab, and names the kind alongside the table rather than
      // inside it.
      if (typeof node.contentType === 'string') contentType = node.contentType;
      if (node.metric === SOURCE_METRIC && typeof node.total === 'number') headline.push(node);

      // Some cards carry a plain view count for a video alongside their own
      // figures - the retention curve is one - rather than a metric column.
      if (typeof node.videoId === 'string' && node.metricTotals && typeof node.metricTotals.views === 'number') {
        entities.push({
          videoId: node.videoId,
          apply: (function (totals) { return function (value) { totals.views = value; }; })(node.metricTotals),
          holder: node.metricTotals
        });
      }

      // The latest-video card ranks the video against recent uploads, each
      // entry naming a video and its figure over the same span since publishing.
      if (node.ranking && Array.isArray(node.ranking.entities) && node.ranking.entities.length) {
        var ranked = node.ranking.entities.filter(function (item) {
          return item && item.entity && typeof item.entity.videoId === 'string' &&
            item.metric && item.metric.type === SOURCE_METRIC &&
            item.value && typeof item.value.double === 'number';
        });
        // The card around the ranking compares its video against the same
        // videos, so it is kept alongside for its comparison to be redone
        // from the same figures.
        if (ranked.length === node.ranking.entities.length) rankings.push({ ranking: node.ranking, holder: node });
      }

      // The latest-video card reports each of its metrics as a row of its own,
      // naming the video once at the top.
      if (node.video && typeof node.video.externalVideoId === 'string' && node.metricsTable && Array.isArray(node.metricsTable.metricRows)) {
        var snapshotId = node.video.externalVideoId;
        node.metricsTable.metricRows.forEach(function (row) {
          if (!row.metric || row.metric.type !== SOURCE_METRIC || !row.value || typeof row.value.double !== 'number') return;
          entities.push({
            videoId: snapshotId,
            apply: (function (target) { return function (value) { target.value.double = value; }; })(row),
            holder: row
          });
        });
      }
      if (node.personalizedHeaderCardData && typeof node.personalizedHeaderCardData.title === 'string') {
        headers.push(node.personalizedHeaderCardData);
      }
      if (Array.isArray(node.metricColumns)) {
        for (var c = 0; c < node.metricColumns.length; c++) {
          var column = node.metricColumns[c];
          if (column && column.metric && column.metric.type === SOURCE_METRIC && (column.counts || column.percentages)) {
            tables.push({ table: node, column: column, realtime: realtime, contentType: contentType });
            chains.push({ path: stack.slice(), cardIndex: cardIndex });
          }
        }
      }
      var keys = Object.keys(node);
      for (var k = 0; k < keys.length; k++) {
        // The value under a card's key is the next thing pushed, so its place
        // on the path is the path's current length.
        walk(node[keys[k]], depth + 1, realtime || keys[k] === 'latestActivityCardData', contentType,
          /CardData$/.test(keys[k]) ? stack.length : cardIndex);
      }
      stack.pop();
    }

    walk(payload, 0, false, null, -1);
    nearestWindows(tables, chains);
    return { headline: headline, tables: tables, headers: headers, entities: entities, rankings: rankings };
  }

  // A table beside a timestamp chart usually covers the chart's window, so each
  // table learns the window of the chart it sits closest to: the one it shares
  // the deepest container with. That chart only makes the table realtime when
  // the container they share lies inside the table's own card. A chart in some
  // other card, or a payload with no cards at all, says nothing about the
  // table, which then goes on following the screen's period. The paths are
  // kept apart from the entries and dropped here, so nothing of them can reach
  // a payload that is written back out.
  function nearestWindows(tables, chains) {
    var charts = [];
    tables.forEach(function (entry, index) {
      var dimension = tableDimension(entry.table);
      if (!dimension || !dimension.timestamps || !dimension.labels || !dimension.labels.length) return;
      charts.push({ path: chains[index].path, range: timestampRange(dimension.labels) });
    });
    if (!charts.length) return;

    tables.forEach(function (entry, index) {
      var path = chains[index].path;
      var best = null;
      var bestShared = -1;
      charts.forEach(function (chart) {
        var shared = -1;
        var limit = Math.min(path.length, chart.path.length);
        while (shared + 1 < limit && path[shared + 1] === chart.path[shared + 1]) shared++;
        // A later chart wins a tie, as the last one did when there was only a
        // single window for the whole payload.
        if (shared >= bestShared) { bestShared = shared; best = chart; }
      });
      if (!best || bestShared < 0) return;
      entry.window = best.range;
      var cardIndex = chains[index].cardIndex;
      if (cardIndex >= 0 && bestShared >= cardIndex) entry.realtime = true;
    });
  }

  // The gap between the first two buckets gives the granularity, so an hourly
  // chart and a minute-by-minute one are both covered exactly.
  function timestampRange(labels) {
    var stamps = labels.map(Number);
    var bucket = stamps.length > 1 ? stamps[1] - stamps[0] : HOUR_MS;
    return { kind: 'hours', startMs: stamps[0], endMs: stamps[stamps.length - 1] + bucket };
  }

  function columnLabels(column) {
    if (!column) return null;
    if (column.strings) return column.strings.values;
    if (column.timestamps) return column.timestamps.values;
    if (column.dateIds) return column.dateIds.values;
    if (column.enumValues) return column.enumValues.values;
    return null;
  }

  // A table listing sources and their details together: "YouTube recommendations"
  // with "YouTube Home" and "Up next" beneath it. The server will not answer a
  // query for both at once, but it will answer each on its own, and a detail
  // belongs to exactly one source, so the two answers rebuild the table.
  function sourceHierarchy(table) {
    var columns = table.dimensionColumns;
    if (!columns || columns.length !== 2) return null;

    var types = null;
    var details = null;
    for (var i = 0; i < columns.length; i++) {
      var type = columns[i].dimension && columns[i].dimension.type;
      if (type === 'TRAFFIC_SOURCE_TYPE') types = columnLabels(columns[i]);
      if (type === 'TRAFFIC_SOURCE_DETAIL') details = columnLabels(columns[i]);
    }
    if (!types || !details || types.length !== details.length || !types.length) return null;
    return { types: types, details: details };
  }

  // The server answers a query split by more than one dimension for most
  // pairings, so a table like age against gender can be rebuilt by matching
  // each row on the whole set of names that identify it. Two exceptions stand:
  // a run of time buckets split by something else is a sparkline, too large and
  // pointless to rebuild, and traffic sources against their details are refused
  // outright, which the hierarchy path handles instead.
  function tableDimensions(table) {
    var columns = table.dimensionColumns;
    if (!columns || !columns.length) return null;

    var described = [];
    for (var i = 0; i < columns.length; i++) {
      var column = columns[i];
      if (!column || !column.dimension || !column.dimension.type) return null;
      var labels = columnLabels(column);
      if (!labels || !labels.length) return null;
      described.push({ type: column.dimension.type, labels: labels, time: !!(column.timestamps || column.dateIds) });
    }

    if (described.length > 1 && described.some(function (d) { return d.time; })) return null;
    return described;
  }

  // Row keys join every name that identifies the row, so a two-way table maps
  // by the pair rather than by either half.
  function rowKeys(described) {
    var count = described[0].labels.length;
    var keys = [];
    for (var row = 0; row < count; row++) {
      var parts = [];
      for (var d = 0; d < described.length; d++) parts.push(String(described[d].labels[row]));
      keys.push(parts.join('\u0000'));
    }
    return keys;
  }

  function answerKeys(table, described) {
    if (!table.columns) return null;
    var ordered = [];
    for (var d = 0; d < described.length; d++) {
      var match = null;
      for (var c = 0; c < table.columns.length; c++) if (table.columns[c].type === described[d].type) match = table.columns[c];
      if (!match) return null;
      ordered.push(match.labels);
    }
    var keys = [];
    for (var row = 0; row < ordered[0].length; row++) {
      var parts = [];
      for (var i = 0; i < ordered.length; i++) parts.push(String(ordered[i][row]));
      keys.push(parts.join('\u0000'));
    }
    return keys;
  }

  // Each tab of a by-content-type card is a table of its own, and the figures
  // behind it cover that kind of content alone. The query names the kind the
  // way the analytics backend does, which is not the way the card does.
  var CONTENT_TYPE_VALUES = {
    CONTENT_ANALYSIS_TYPE_ALL_CONTENT: null,
    CONTENT_ANALYSIS_TYPE_VIDEO: 'VIDEO_ON_DEMAND',
    CONTENT_ANALYSIS_TYPE_SHORTS: 'SHORTS',
    CONTENT_ANALYSIS_TYPE_LIVE_STREAMS: 'LIVE_STREAM'
  };

  // Returns the restricts a table's query needs, or null for a kind of content
  // this does not know how to ask about - a podcast tab, say - in which case
  // the table is left raw rather than filled with the whole channel's figures.
  function contentTypeRestricts(ctx, entry) {
    if (!entry.contentType) return ctx.restricts;
    if (!Object.prototype.hasOwnProperty.call(CONTENT_TYPE_VALUES, entry.contentType)) return null;
    var value = CONTENT_TYPE_VALUES[entry.contentType];
    if (!value) return ctx.restricts;
    return ctx.restricts.concat([{ dimension: { type: 'CREATOR_CONTENT_TYPE' }, inValues: [value] }]);
  }

  function tableDimension(table) {
    var columns = table.dimensionColumns;
    if (!columns || columns.length !== 1) return null;
    var column = columns[0];
    if (!column || !column.dimension) return null;
    // A traffic source, device type and the like arrive as enumerated names.
    return { type: column.dimension.type, labels: columnLabels(column), timestamps: !!column.timestamps };
  }

  // "Your channel got 24 views in the last 7 days" quotes the figure the
  // headline card shows, so it is only touched when the number in it matches
  // the raw total that was just replaced.
  function rewriteHeaderSentence(header, rawTotal, engagedTotal) {
    var match = header.title.match(/([\d,]+)\s+views\b/);
    if (!match) return false;
    if (Number(match[1].replace(/,/g, '')) !== rawTotal) return false;
    header.title = header.title.replace(match[0], engagedTotal.toLocaleString() + ' engaged views');
    return true;
  }

  // The key metric card is the one place where the extension can rename safely:
  // the tab's configured metric and the figure it labels are both in this
  // payload, so they are renamed together and Studio stays consistent.
  function renameTabConfigs(payload) {
    function walk(node, depth) {
      if (depth > 14 || node === null || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        for (var i = 0; i < node.length; i++) walk(node[i], depth + 1);
        return;
      }
      if (node.metricTabConfig && node.metricTabConfig.metric === SOURCE_METRIC) {
        node.metricTabConfig.metric = TARGET_METRIC;
      }
      var keys = Object.keys(node);
      for (var k = 0; k < keys.length; k++) walk(node[keys[k]], depth + 1);
    }
    walk(payload, 0);
  }

  /* --------------------------------------------------------- conversion */

  // A realtime table follows the window of the chart beside it; any other
  // follows the screen's period, and borrows a chart's window only when the
  // screen has no period to give.
  function tableRange(entry, ctx, hourlyRange) {
    if (entry.realtime) return entry.window || hourlyRange;
    return ctx.range || entry.window || hourlyRange;
  }

  // Describes every query an analytics payload needs, so they can all be asked
  // for at once.
  function planConversion(payload, ctx) {
    var found = collectTargets(payload);
    var nodes = [];
    var plans = [];

    // The realtime card states its own window through the hours it charts, and
    // the video table beside it covers those same hours, so each table already
    // carries the window of the chart nearest to it. This last chart's window
    // is what is left when a table has none of its own, so a payload that
    // carries no screen period at all still has a range to work from.
    var hourlyRange = null;
    found.tables.forEach(function (entry) {
      var dimension = tableDimension(entry.table);
      if (!dimension || !dimension.timestamps || !dimension.labels || !dimension.labels.length) return;
      hourlyRange = timestampRange(dimension.labels);
    });

    found.headline.forEach(function (content, index) {
      var range = seriesRange(content.mainSeries && content.mainSeries.datums, ctx.offsetSecs);
      if (!range) return;
      var keys = { total: 'rv_total_' + index, series: 'rv_series_' + index, previous: 'rv_prev_' + index };
      var cumulative = !!(content.mainSeries && content.mainSeries.isCumulative);

      if (cumulative) {
        // A chart that runs to this moment is rebuilt from time buckets rather
        // than from a single total, so the line and the figure above it are the
        // same arithmetic and cannot disagree.
        //
        // The buckets have to be at least as fine as the chart's own points: a
        // "since published" chart draws several points inside one day, and a
        // day-sized bucket cannot say how much of that day had accrued by each
        // of them. Hours are used for a window short enough to make that
        // sensible, and days plus today's hours for anything longer, since the
        // daily store trails the live one by hours - most of a new video's
        // views.
        var todayStart = startOfToday(ctx.offsetSecs);
        var liveStart = Math.min(Math.floor(range.startMs / HOUR_MS) * HOUR_MS, todayStart);
        var liveEnd = Math.ceil(Date.now() / HOUR_MS) * HOUR_MS;

        if (Date.now() - range.startMs <= HOURLY_WINDOW_LIMIT_MS) {
          keys.hours = 'rv_hours_' + index;
          nodes.push({
            key: keys.hours,
            value: { query: buildQuery({ dimensions: [{ type: 'HOUR' }], range: { kind: 'hours', startMs: liveStart, endMs: liveEnd }, restricts: ctx.restricts, currency: ctx.currency }) }
          });
        } else {
          keys.days = 'rv_days_' + index;
          nodes.push({
            key: keys.days,
            value: { query: buildQuery({ dimensions: [{ type: 'DAY' }], range: dayRange(range.startMs, todayStart, ctx.offsetSecs), restricts: ctx.restricts, currency: ctx.currency }) }
          });
          if (liveEnd > todayStart) {
            keys.hours = 'rv_hours_' + index;
            nodes.push({
              key: keys.hours,
              value: { query: buildQuery({ dimensions: [{ type: 'HOUR' }], range: { kind: 'hours', startMs: todayStart, endMs: liveEnd }, restricts: ctx.restricts, currency: ctx.currency }) }
            });
          }
        }
      }

      // Kept as a fallback for a cumulative card whose buckets are refused.
      nodes.push({ key: keys.total, value: { query: buildQuery({ dimensions: [], range: range, restricts: ctx.restricts, currency: ctx.currency }) } });
      if (!cumulative) {
        nodes.push({ key: keys.series, value: { query: buildQuery({ dimensions: [{ type: 'DAY' }], range: range, restricts: ctx.restricts, currency: ctx.currency }) } });
      }

      if (typeof content.previousTotal === 'number') {
        nodes.push({
          key: keys.previous,
          value: { query: buildQuery({ dimensions: [], range: previousRange(range, ctx.offsetSecs), restricts: ctx.restricts, currency: ctx.currency }) }
        });
      }
      if (content.typicalPerformanceTotal) {
        var typicalNode = typicalHistoryNode('rv_typical_' + index, ctx, range);
        if (typicalNode) {
          nodes.push(typicalNode);
          keys.typical = typicalNode.key;
        }
      }

      plans.push({
        kind: 'headline',
        content: content,
        rawTotal: content.total,
        range: range,
        cumulative: cumulative,
        keys: keys,
        headers: found.headers
      });
    });

    found.tables.forEach(function (entry, index) {
      // A dashboard column was answered by a query whose metric was swapped on
      // the way out, so it already holds engaged figures over the window the
      // server chose for it. Asking again would swap that window for the
      // screen's own and overwrite the right figures with wrong ones.
      if (ctx.preConverted && ctx.preConverted.indexOf(entry.column) !== -1) return;

      var scoped = contentTypeRestricts(ctx, entry);
      if (!scoped) { log('left raw: a', entry.contentType, 'table, which cannot be asked for'); return; }

      var hierarchy = sourceHierarchy(entry.table);
      if (hierarchy) {
        var pairRange = tableRange(entry, ctx, hourlyRange);
        if (!pairRange) return;

        var typeKey = 'rv_pairs_' + index + '_type';
        nodes.push({
          key: typeKey,
          value: { query: buildQuery({ dimensions: [{ type: 'TRAFFIC_SOURCE_TYPE' }], range: pairRange, restricts: scoped, currency: ctx.currency }) }
        });

        var prefixes = {};
        hierarchy.details.forEach(function (label) {
          var name = String(label || '');
          if (!name) return;
          prefixes[name.split('.')[0]] = true;
        });
        var detailKeys = Object.keys(prefixes).map(function (prefix, part) {
          var key = 'rv_pairs_' + index + '_detail' + part;
          nodes.push({
            key: key,
            value: {
              query: buildQuery({
                dimensions: [{ type: 'TRAFFIC_SOURCE_DETAIL' }],
                range: pairRange,
                restricts: scoped.concat([{ dimension: { type: 'TRAFFIC_SOURCE_TYPE' }, inValues: [prefix] }]),
                currency: ctx.currency,
                limit: Math.max(hierarchy.details.length, 25)
              })
            }
          });
          return key;
        });

        plans.push({ kind: 'pairs', entry: entry, hierarchy: hierarchy, typeKey: typeKey, detailKeys: detailKeys });
        return;
      }

      var described = tableDimensions(entry.table);
      if (described && described.length > 1) {
        var wideRange = tableRange(entry, ctx, hourlyRange);
        if (!wideRange) return;
        // A two-way table has as many rows as the pairings that occurred, so
        // the page has to be asked for large enough to hold all of them.
        var wideRestricts = scoped.slice();
        described.forEach(function (d) {
          if (d.type === 'VIDEO' || d.type === 'PLAYLIST') {
            wideRestricts = wideRestricts.concat([{ dimension: { type: d.type }, inValues: d.labels }]);
          }
        });

        var wideKey = 'rv_wide_' + index;
        nodes.push({
          key: wideKey,
          value: {
            query: buildQuery({
              dimensions: described.map(function (d) { return { type: d.type }; }),
              range: wideRange,
              restricts: wideRestricts,
              currency: ctx.currency,
              limit: Math.max(described[0].labels.length, 50)
            })
          }
        });
        plans.push({ kind: 'wide', entry: entry, described: described, keys: [wideKey] });
        return;
      }

      var dimension = tableDimension(entry.table);
      if (!dimension || !dimension.labels || !dimension.labels.length) return;

      // A table's own dimension tells the range: an hourly chart spans the
      // buckets it draws, everything else follows the screen's period.
      // A realtime table follows the hours its card draws; everything else
      // follows the period the screen was asked for.
      var range = tableRange(entry, ctx, hourlyRange);
      if (dimension.timestamps && dimension.labels.length) range = timestampRange(dimension.labels);
      if (!range) return;

      var restricts = scoped.slice();
      var isEntityDimension = dimension.type === 'VIDEO' || dimension.type === 'PLAYLIST';
      if (isEntityDimension) restricts = restricts.concat([{ dimension: { type: dimension.type }, inValues: dimension.labels }]);

      // Traffic source detail - a search term, a linking site - is only
      // answered when the query says which kind of source it belongs to. The
      // row names carry that as a prefix, so they are grouped by it and asked
      // for a group at a time.
      var groups = [{ restricts: restricts, rows: dimension.labels }];
      if (dimension.type === 'TRAFFIC_SOURCE_DETAIL') {
        var byPrefix = {};
        dimension.labels.forEach(function (label) {
          var prefix = String(label).split('.')[0];
          (byPrefix[prefix] = byPrefix[prefix] || []).push(label);
        });
        groups = Object.keys(byPrefix).map(function (prefix) {
          return {
            restricts: restricts.concat([{ dimension: { type: 'TRAFFIC_SOURCE_TYPE' }, inValues: [prefix] }]),
            rows: byPrefix[prefix]
          };
        });
      }

      var keys = groups.map(function (group, part) {
        var key = 'rv_table_' + index + '_' + part;
        nodes.push({
          key: key,
          value: {
            query: buildQuery({
              dimensions: [{ type: dimension.type }],
              range: range,
              restricts: group.restricts,
              currency: ctx.currency,
              limit: isEntityDimension || dimension.type === 'TRAFFIC_SOURCE_DETAIL' ? Math.max(group.rows.length, 25) : undefined
            })
          }
        });
        return key;
      });

      plans.push({ kind: 'table', entry: entry, labels: dimension.labels, keys: keys });
    });

    if (found.entities.length) {
      // These cards count a video's whole life rather than the screen's period,
      // so they are asked for over that regardless of what the screen selected.
      var entityRange = lifetimeRange();
      var ids = found.entities.map(function (entity) { return entity.videoId; });
      var entityKey = 'rv_entities';
      nodes.push({
        key: entityKey,
        value: {
          query: buildQuery({
            dimensions: [{ type: 'VIDEO' }],
            range: entityRange,
            restricts: ctx.restricts.concat([{ dimension: { type: 'VIDEO' }, inValues: ids }]),
            currency: ctx.currency,
            limit: ids.length
          })
        }
      });
      plans.push({ kind: 'entities', entities: found.entities, key: entityKey });
    }

    return { nodes: nodes, plans: plans, found: found, payload: payload };
  }

  // Not every card reports its figures as metric columns. The latest-video
  // snapshot does not, and neither does anything Studio adds in future. Rather
  // than enumerate them, a card that mentions the raw metric anywhere in its
  // data and had nothing converted inside it is taken at its word: it is still
  // showing raw views, and the wording on that screen must be left alone.
  // Serialises a card's data without the notices attached to it. Those name the
  // raw metric - they are the "views are counted differently now" warnings - so
  // including them would make every card look as though it reported raw views.
  var NOTICE_KEYS = { anomalies: 1, columnAnomalies: 1, anomalyContext: 1 };

  function describeFigures(data) {
    return JSON.stringify(data, function (key, value) {
      return Object.prototype.hasOwnProperty.call(NOTICE_KEYS, key) ? undefined : value;
    });
  }

  function cardsLeftRaw(payload, converted) {
    if (!payload || !Array.isArray(payload.cards)) return false;

    function holds(node, column, depth) {
      if (depth > 16 || node === null || typeof node !== 'object') return false;
      if (node === column) return true;
      if (Array.isArray(node)) {
        for (var i = 0; i < node.length; i++) if (holds(node[i], column, depth + 1)) return true;
        return false;
      }
      var keys = Object.keys(node);
      for (var k = 0; k < keys.length; k++) if (holds(node[keys[k]], column, depth + 1)) return true;
      return false;
    }

    for (var c = 0; c < payload.cards.length; c++) {
      var card = payload.cards[c];
      if (!card || card.isHidden) continue;

      var dataKeys = Object.keys(card).filter(function (key) { return /CardData$/.test(key); });
      for (var d = 0; d < dataKeys.length; d++) {
        var data = card[dataKeys[d]];
        var text;
        try { text = describeFigures(data); } catch (e) { continue; }
        // Either it names the raw metric, or it reports a view count under its
        // own name, as the latest-video snapshot does.
        var mentionsMetric = text.indexOf('"' + SOURCE_METRIC + '"') !== -1;
        var mentionsCount = /"(externalViewCount|viewCount|views)"\s*:/.test(text);
        if (!mentionsMetric && !mentionsCount) continue;

        // A card holding metric columns has already been judged one column at a
        // time, sparklines excepted. This is about the other kind: a card that
        // reports its figures some other way entirely, which the substitution
        // never had a chance to touch.
        if (text.indexOf('"metricColumns"') !== -1) continue;

        var touched = converted.some(function (item) { return holds(data, item, 0); });
        if (!touched) {
          log('left raw by an unfamiliar card:', dataKeys[d]);
          return true;
        }
      }
    }
    return false;
  }

  // Every figure the screen still reports as a raw view. Wording is only
  // corrected when there are none left, so a table that could not be converted
  // is never captioned as though it had been.
  function anyRawFiguresLeft(payload, converted) {
    var left = false;
    (function walk(node, depth) {
      if (left || depth > 14 || node === null || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        for (var i = 0; i < node.length; i++) walk(node[i], depth + 1);
        return;
      }
      if (Array.isArray(node.metricColumns)) {
        // A sparkline - a run of time buckets split by something else - draws a
        // shape rather than captioned figures, and cannot be converted. Nor can
        // a table with no rows. Neither carries a caption, so neither stands in
        // the way of correcting the wording elsewhere on the screen.
        //
        // Any other table split two ways is a real table with real figures in
        // it: it cannot be converted either, but it is captioned, so it does.
        var dimensions = node.dimensionColumns;
        var sparkline = dimensions && dimensions.length > 1 && dimensions.some(function (column) {
          return !!(column.timestamps || column.dateIds);
        });
        var rows = dimensions && dimensions.length ? columnLabels(dimensions[0]) : null;
        var hasRows = !dimensions || !dimensions.length || (rows && rows.length);

        if (!sparkline && hasRows) {
          for (var c = 0; c < node.metricColumns.length; c++) {
            var column = node.metricColumns[c];
            if (!column || !column.metric || column.metric.type !== SOURCE_METRIC) continue;
            if (!column.counts && !column.percentages) continue;
            if (converted.indexOf(column) === -1) {
              log('left raw:', (dimensions && dimensions[0] && dimensions[0].dimension && dimensions[0].dimension.type) || 'a table with no dimension');
              left = true;
              return;
            }
          }
        }
      }
      var keys = Object.keys(node);
      for (var k = 0; k < keys.length; k++) walk(node[keys[k]], depth + 1);
    })(payload, 0);
    return left;
  }

  // Turns whatever the queries answered into buckets of {startMs, value}, in
  // time order, whether they came back as days or as hours.
  function collectBuckets(item, results, ctx) {
    var buckets = [];

    function add(table, spanMs, toMs) {
      if (!table || !table.labels) return;
      for (var i = 0; i < table.labels.length; i++) {
        buckets.push({ startMs: toMs(table.labels[i]), spanMs: spanMs, value: Number(table.values[i]) });
      }
    }

    add(results[item.keys.days], DAY_MS, function (label) { return dateIdToMs(Number(label)) - ctx.offsetSecs * 1000; });
    add(results[item.keys.hours], HOUR_MS, function (label) { return Number(label); });
    if (!item.cumulative) add(results[item.keys.series], DAY_MS, function (label) { return dateIdToMs(Number(label)) - ctx.offsetSecs * 1000; });

    buckets.sort(function (a, b) { return a.startMs - b.startMs; });
    return buckets;
  }

  // Each point on the line is worth everything that had accrued by the moment
  // it marks, so several points inside one bucket share that bucket's figure
  // rather than each being credited with it.
  //
  // A point that lands on a bucket's start is credited with the whole bucket
  // when the points are no finer than the buckets, which is how Studio draws
  // a daily line: the point for a day carries that day's figure. When the
  // points are finer - a new video's chart marks every few minutes, while the
  // engaged figures only come by the hour - crediting the whole bucket at once
  // would draw a staircase that climbs once an hour and lies flat in between.
  // Each bucket is spread evenly across its span instead, so a point twenty
  // minutes into an hour is worth a third of that hour.
  function fillSeries(datums, buckets, cumulative) {
    var index = 0;
    var running = 0;
    var spread = cumulative && pointsFinerThanBuckets(datums, buckets);
    var now = Date.now();
    for (var d = 0; d < datums.length; d++) {
      var upTo = datums[d].x;
      var latest = 0;
      while (index < buckets.length && bucketCountedBy(buckets[index], upTo, spread)) {
        running += buckets[index].value;
        latest = buckets[index].value;
        index++;
      }
      var partial = 0;
      if (spread && index < buckets.length && buckets[index].startMs < upTo) {
        partial = partOfBucket(buckets[index], upTo, now);
      }
      datums[d].y = cumulative ? running + partial : latest;
    }
  }

  function bucketCountedBy(bucket, upTo, spread) {
    return spread ? bucket.startMs + bucket.spanMs <= upTo : bucket.startMs <= upTo;
  }

  // How much of a bucket had accrued by a moment inside it. A bucket still
  // being filled has only run up to this moment, so what it holds so far is
  // spread over the part of it that has passed rather than over the whole
  // hour it will eventually cover.
  function partOfBucket(bucket, upToMs, nowMs) {
    var end = Math.min(bucket.startMs + bucket.spanMs, Math.max(nowMs, bucket.startMs + 1));
    var fraction = (upToMs - bucket.startMs) / (end - bucket.startMs);
    return bucket.value * Math.min(1, Math.max(0, fraction));
  }

  // Everything a run of buckets had credited by a given moment: every bucket
  // that had finished by then in full, plus the share of the one still running.
  // It works the share out with partOfBucket, the same routine the chart's line
  // uses, and counts the way that line counts when its points are finer than
  // its buckets - which is the mode a new video's since-published chart draws
  // in. A figure worked out this way and a point on that line therefore agree.
  function accruedBy(buckets, upToMs, nowMs) {
    var total = 0;
    for (var i = 0; i < buckets.length; i++) {
      var bucket = buckets[i];
      if (bucket.startMs + bucket.spanMs <= upToMs) total += bucket.value;
      else if (bucket.startMs < upToMs) total += partOfBucket(bucket, upToMs, nowMs);
    }
    return total;
  }

  function pointsFinerThanBuckets(datums, buckets) {
    if (datums.length < 2 || !buckets.length) return false;
    var step = Infinity;
    for (var d = 1; d < datums.length; d++) step = Math.min(step, datums[d].x - datums[d - 1].x);
    var span = Infinity;
    for (var b = 0; b < buckets.length; b++) span = Math.min(span, buckets[b].spanMs);
    return step < span;
  }

  function applyConversion(plan, results, ctx) {
    var changed = false;
    var tablesFound = 0;
    var tablesConverted = 0;
    var converted = (ctx.preConverted || []).slice();

    plan.plans.forEach(function (item) {
      if (item.kind === 'headline') {
        // Whatever the granularity, the answer becomes a list of buckets in
        // time order. The figure is their sum and the line is their running
        // total, so the two always agree.
        var buckets = collectBuckets(item, results, ctx);
        var total = results[item.keys.total];

        // A fixed window keeps the figure the server gives for it. A window
        // running to this moment has no such figure that is up to date, so it
        // is the sum of the buckets the line is drawn from.
        var figure = null;
        if (item.cumulative && buckets.length) {
          figure = buckets.reduce(function (sum, bucket) { return sum + bucket.value; }, 0);
        } else if (total && total.values.length) {
          figure = Number(total.values[0]);
        } else if (buckets.length) {
          figure = buckets.reduce(function (sum, bucket) { return sum + bucket.value; }, 0);
        }
        if (figure === null) return;

        item.content.total = figure;
        item.content.metric = TARGET_METRIC;
        converted.push(item.content);
        changed = true;

        item.headers.forEach(function (header) {
          rewriteHeaderSentence(header, item.rawTotal, item.content.total);
        });

        var previous = results[item.keys.previous];
        if (previous && previous.values.length) item.content.previousTotal = Number(previous.values[0]);
        else delete item.content.previousTotal;

        var mainSeries = item.content.mainSeries;
        var datums = mainSeries && mainSeries.datums;
        if (buckets.length && datums) {
          fillSeries(datums, buckets, item.cumulative);
          if (item.cumulative && datums.length) datums[datums.length - 1].y = figure;
        } else if (datums) {
          // Without figures to draw it from, the line would still be the raw
          // metric under an engaged label, so drop it rather than mislead.
          delete item.content.mainSeries;
        }

        var history = item.keys.typical ? results[item.keys.typical] : null;
        var typical = history ? typicalFromHistory(history, ctx, item.range) : null;
        if (typical) item.content.typicalPerformanceTotal = typical;
        else delete item.content.typicalPerformanceTotal;

        // Drawn behind the line, and modelled on the raw metric.
        delete item.content.typicalPerformanceSeries;
        delete item.content.anomalies;
      }

      if (item.kind === 'entities') {
        var counts = results[item.key];
        if (!counts || !counts.labels) return;
        var byVideo = {};
        for (var e = 0; e < counts.labels.length; e++) byVideo[counts.labels[e]] = Number(counts.values[e]);
        item.entities.forEach(function (entity) {
          if (!Object.prototype.hasOwnProperty.call(byVideo, entity.videoId)) return;
          entity.apply(byVideo[entity.videoId]);
          converted.push(entity.holder);
          changed = true;
        });
      }

      if (item.kind === 'pairs') {
        tablesFound++;
        var typeAnswer = results[item.typeKey];
        var detailAnswers = item.detailKeys.map(function (key) { return results[key]; });
        if (!typeAnswer || detailAnswers.some(function (answer) { return !answer; })) {
          log('no answer for the traffic hierarchy');
          return;
        }

        var byType = {};
        if (typeAnswer.labels) {
          for (var ti = 0; ti < typeAnswer.labels.length; ti++) byType[String(typeAnswer.labels[ti])] = Number(typeAnswer.values[ti]);
        }
        var byDetail = {};
        detailAnswers.forEach(function (answer) {
          if (!answer.labels) return;
          for (var di = 0; di < answer.labels.length; di++) byDetail[String(answer.labels[di])] = Number(answer.values[di]);
        });

        // A row naming a detail takes the detail's figure; a row naming only a
        // source takes the source's.
        var pairValues = item.hierarchy.types.map(function (type, row) {
          var detail = String(item.hierarchy.details[row] || '');
          if (detail && Object.prototype.hasOwnProperty.call(byDetail, detail)) return byDetail[detail];
          if (!detail && Object.prototype.hasOwnProperty.call(byType, String(type))) return byType[String(type)];
          return 0;
        });

        if (item.entry.column.counts) item.entry.column.counts.values = pairValues;
        var pairTotal = pairValues.reduce(function (a, b) { return a + b; }, 0);
        (item.entry.table.metricColumns || []).forEach(function (column) {
          if (!column.percentages || !column.metric || column.metric.type !== SOURCE_METRIC) return;
          column.percentages.values = pairValues.map(function (value) { return pairTotal ? (value / pairTotal) * 100 : 0; });
        });

        converted.push(item.entry.column);
        tablesConverted++;
        changed = true;
      }

      if (item.kind === 'wide') {
        tablesFound++;
        var wide = results[item.keys[0]];
        if (!wide) { log('no answer for the', item.described.map(function (d) { return d.type; }).join(' by '), 'table'); return; }

        var wanted = rowKeys(item.described);
        var answered = wide.labels ? answerKeys(wide, item.described) : [];
        if (wide.labels && !answered) { log('could not line up the', item.described.map(function (d) { return d.type; }).join(' by '), 'table'); return; }

        var byRow = {};
        for (var w = 0; w < answered.length; w++) byRow[answered[w]] = Number(wide.values[w]);

        var wideValues = wanted.map(function (key) {
          return Object.prototype.hasOwnProperty.call(byRow, key) ? byRow[key] : 0;
        });
        var wideTotal = wideValues.reduce(function (a, b) { return a + b; }, 0);

        if (item.entry.column.counts) item.entry.column.counts.values = wideValues;
        (item.entry.table.metricColumns || []).forEach(function (column) {
          if (!column.percentages || !column.metric || column.metric.type !== SOURCE_METRIC) return;
          column.percentages.values = wideValues.map(function (value) { return wideTotal ? (value / wideTotal) * 100 : 0; });
        });

        converted.push(item.entry.column);
        tablesConverted++;
        changed = true;
      }

      if (item.kind === 'table') {
        tablesFound++;
        // Every part of the table has to have been answered. A table half
        // filled from figures and half left raw would be worse than either.
        var answers = item.keys.map(function (key) { return results[key]; });
        if (answers.some(function (answer) { return !answer; })) {
          log('no answer for the', (tableDimension(item.entry.table) || {}).type || 'unnamed', 'table',
            '| rows', item.labels.length, '| first', String(item.labels[0]).slice(0, 40));
          return;
        }

        // An answer with no rows at all is not a failure: it means there were no
        // engaged views in that window, so every row of the table is zero. A
        // failed query is a different thing, and arrives as nothing at all.
        var byLabel = {};
        answers.forEach(function (answer) {
          if (!answer.labels) return;
          for (var r = 0; r < answer.labels.length; r++) byLabel[String(answer.labels[r])] = Number(answer.values[r]);
        });
        converted.push(item.entry.column);
        var replacement = item.labels.map(function (label) {
          var name = String(label);
          return Object.prototype.hasOwnProperty.call(byLabel, name) ? byLabel[name] : 0;
        });
        var total = replacement.reduce(function (a, b) { return a + b; }, 0);

        if (item.entry.column.counts) item.entry.column.counts.values = replacement;

        // Some tables report only each row's share of the views rather than the
        // views themselves. Those shares describe the raw metric until they are
        // worked out again from the figures fetched here.
        (item.entry.table.metricColumns || []).forEach(function (column) {
          if (!column.percentages || !column.metric || column.metric.type !== SOURCE_METRIC) return;
          column.percentages.values = replacement.map(function (value) {
            return total ? (value / total) * 100 : 0;
          });
        });
        // The metric keeps its name. Studio matches a card's configured metric
        // against the columns it receives, and a column it cannot find makes it
        // discard the whole screen, so only the numbers change here and the
        // wording is corrected in the page instead.
        tablesConverted++;
        changed = true;
      }
    });

    // Only claim the wording is safe to change when every table on the screen
    // really was converted; a half-converted screen keeps Studio's own labels.
    // The latest-video snapshot reports its figures outside the shapes handled
    // here, so a screen carrying one is not relabelled either - otherwise its
    // raw count would be captioned as an engaged one.
    var leftRaw = anyRawFiguresLeft(plan.payload, converted) || cardsLeftRaw(plan.payload, converted);
    var vouch = tablesFound > 0 && tablesFound === tablesConverted && !leftRaw;
    log('wording:', vouch ? 'safe to correct' : 'left as Studio wrote it',
      '| tables', tablesConverted + '/' + tablesFound, '| anything raw:', leftRaw);
    if (vouch) markConverted('analytics');
    else if (tablesFound > 0 || leftRaw) markUnconverted('analytics');

    return changed;
  }

  // Names the cards a response carries, so a card Studio has started sending
  // under a new name shows up in the console when the debug switch is on.
  function logCards(payload) {
    if (!debugEnabled() || !payload || !Array.isArray(payload.cards)) return;
    var names = [];
    payload.cards.forEach(function (card) {
      if (!card || typeof card !== 'object' || card.isHidden) return;
      Object.keys(card).forEach(function (key) { if (/CardData$/.test(key)) names.push(key); });
    });
    log('cards: ' + names.join(', '));
  }

  function convertAnalytics(payload, ctx) {
    logCards(payload);
    var plan = planConversion(payload, ctx);
    if (plan.nodes.length === 0 && plan.found.rankings.length === 0) return Promise.resolve(false);

    var rankings = Promise.all(plan.found.rankings.map(function (entry) {
      return convertRanking(entry.ranking, entry.holder, ctx);
    }));

    return Promise.all([runQueries(ctx, plan.nodes), rankings]).then(function (both) {
      var results = both[0];
      var rankingChanged = both[1].some(Boolean);
      var changed = applyConversion(plan, results, ctx) || rankingChanged;
      if (changed) renameTabConfigs(payload);
      log('analytics converted', { headlines: plan.found.headline.length, tables: plan.found.tables.length, changed: changed });
      return changed;
    });
  }

  /* --------------------------------------------- the latest-video ranking */

  var VIDEO_LIST_REQUEST_PATH = '/youtubei/v1/creator/list_creator_videos';
  var RANKING_LOOKUP_SIZE = 50;

  // A video's publish time never changes, and the card asks for the same
  // handful of videos every time it loads, so the answers are kept for the
  // life of the page rather than fetched again on each one.
  var publishTimes = new Map();
  var PUBLISH_CACHE_LIMIT = 500;

  function rememberPublishTimes(times) {
    Object.keys(times).forEach(function (id) {
      publishTimes.delete(id);
      publishTimes.set(id, times[id]);
      if (publishTimes.size > PUBLISH_CACHE_LIMIT) publishTimes.delete(publishTimes.keys().next().value);
    });
  }

  // The same lookup names each video, for the copy of the ranking drawn on the
  // dashboard. Titles can change, so a later answer replaces an earlier one.
  var videoTitles = new Map();

  function rememberTitles(titles) {
    Object.keys(titles).forEach(function (id) {
      videoTitles.delete(id);
      videoTitles.set(id, titles[id]);
      if (videoTitles.size > PUBLISH_CACHE_LIMIT) videoTitles.delete(videoTitles.keys().next().value);
    });
  }

  // The ranking compares each video over the same stretch of its own life, so
  // every entry needs the moment its video went up. Studio's own video list
  // carries that, asked for with a mask narrow enough to keep the reply small.
  function fetchPublishTimes(ctx, ids) {
    // Every video already dated means the list has nothing left to tell us, so
    // the card costs no request at all.
    var known = {};
    var complete = true;
    ids.forEach(function (id) {
      if (publishTimes.has(id)) known[id] = publishTimes.get(id);
      else complete = false;
    });
    if (complete) return Promise.resolve(known);

    // Standing down means no request of any kind, so a card whose videos the
    // page has already dated is still rebuilt and any other is left alone.
    if (standingDown()) return Promise.resolve(null);

    // A video the list did not date stays undated: it is asked for again next
    // time rather than remembered as missing, since the list may simply not
    // have reached back far enough yet.
    function merged(times) {
      Object.keys(known).forEach(function (id) {
        if (!(id in times)) times[id] = known[id];
      });
      return times;
    }

    if (!ctx.channelId) return Promise.resolve(null);

    var body = {
      filter: { and: { operands: [{ channelIdIs: { value: ctx.channelId } }] } },
      order: 'VIDEO_ORDER_DISPLAY_TIME_DESC',
      pageSize: RANKING_LOOKUP_SIZE,
      mask: { videoId: true, timePublishedSeconds: true, title: true },
      context: ctx.context
    };

    return new Promise(function (resolve) {
      var settled = false;
      function finish(value) { if (!settled) { settled = true; resolve(value); } }
      var timer = setTimeout(function () { log('gave up waiting on the video list'); finish(null); }, QUERY_BUDGET_BASE_MS);

      var xhr = new XMLHttpRequest();
      nativeOpen.call(xhr, 'POST', location.origin + VIDEO_LIST_REQUEST_PATH + '?alt=json', true);
      Object.keys(ctx.headers).forEach(function (name) {
        try { nativeSetRequestHeader.call(xhr, name, ctx.headers[name]); } catch (e) {}
      });
      xhr.withCredentials = true;
      xhr.onload = function () {
        clearTimeout(timer);
        if (xhr.status !== 200) { log('video list lookup returned', xhr.status); finish(null); return; }
        try {
          var parsed = JSON.parse(xhr.responseText);
          var times = {};
          var titles = {};
          (parsed.videos || []).forEach(function (video) {
            if (video && video.videoId && typeof video.title === 'string') titles[video.videoId] = video.title;
            // A video that has not gone up yet reports a publish time of "0".
            // It has no life to measure, so it is left undated deliberately and
            // the ranking it appears in is left exactly as the server sent it.
            if (video && video.videoId && Number(video.timePublishedSeconds) > 0) {
              times[video.videoId] = Number(video.timePublishedSeconds) * 1000;
            }
          });
          rememberPublishTimes(times);
          rememberTitles(titles);
          finish(merged(times));
        } catch (e) { finish(null); }
      };
      xhr.onerror = function () { clearTimeout(timer); finish(null); };
      nativeSend.call(xhr, JSON.stringify(body));
    });
  }

  // Competition ranking, which is what Studio does: a figure's place is one
  // more than the number of figures above it, so equal figures share a place.
  function placeOf(value, values) {
    var above = 0;
    for (var i = 0; i < values.length; i++) if (values[i] > value) above++;
    return above + 1;
  }

  // The row beside the ranking carries the server's judgement of the same
  // figures: a band of what is typical for these videos and an arrow saying
  // where this one sits in it. Both were made from raw views, so both are
  // redone from the engaged figures the ranking was just rebuilt with. A row
  // the server did not judge is left unjudged rather than given a verdict.
  function applySnapshotComparison(holder, ids, figures) {
    if (!holder || !holder.metricsTable || !Array.isArray(holder.metricsTable.metricRows)) return;
    var primary = holder.video && holder.video.externalVideoId;
    var at = ids.indexOf(primary);
    if (at === -1) return;
    var mine = figures[at];

    var sorted = figures.slice().sort(function (a, b) { return a - b; });
    function percentile(fraction) {
      var position = (sorted.length - 1) * fraction;
      var low = Math.floor(position);
      var high = Math.ceil(position);
      return sorted[low] + (sorted[high] - sorted[low]) * (position - low);
    }
    var lower = Math.round(percentile(0.25));
    var upper = Math.round(percentile(0.75));

    holder.metricsTable.metricRows.forEach(function (row) {
      if (!row.metric || row.metric.type !== SOURCE_METRIC) return;
      if (row.typicalRange && row.typicalRange.typicalRange) {
        row.typicalRange.typicalRange = { lowerBound: lower, upperBound: upper };
      }
      if (typeof row.trend === 'string') {
        var trend = mine > upper ? 'TREND_TYPE_UP' : mine < lower ? 'TREND_TYPE_DOWN' : 'TREND_TYPE_TYPICAL';
        if (trend !== row.trend) {
          row.trend = trend;
          // The sentence above the rows was written for the old verdict.
          delete holder.headline;
          delete row.performanceAnalysis;
        }
      }
    });
  }

  // The ranking is remembered whole, under the videos it describes, and its
  // queries decline the memory kept per question. They would hit it: a
  // ranking's windows are rounded out to whole hours, so the same ten
  // questions are asked all through an hour. But the card is one list of
  // figures - the order, the ties, the band beside it - and answering one
  // video from ten minutes ago while the other nine came back fresh would mix
  // the two into a list that describes no moment at all. Worse, that older
  // table is measured against a window that has since grown, so its last hours
  // are simply missing. The queries behind them are retried in the background
  // like any other, and a failed one is no longer cached, so the next time
  // this card loads it asks again rather than settling for what it has.
  var lastGoodRankings = new Map();

  function rankingKey(ids) {
    return ids.slice().sort().join(',');
  }

  function rememberRanking(ids, figures) {
    var key = rankingKey(ids);
    lastGoodRankings.delete(key);
    lastGoodRankings.set(key, { at: Date.now(), ids: ids.slice(), figures: figures });
    if (lastGoodRankings.size > 200) lastGoodRankings.delete(lastGoodRankings.keys().next().value);
  }

  function rememberedRanking(ids) {
    var key = rankingKey(ids);
    var kept = lastGoodRankings.get(key);
    if (!kept) return null;
    if (Date.now() - kept.at > LAST_GOOD_TTL_MS) { lastGoodRankings.delete(key); return null; }
    // The key is the video ids, so a list that matches it holds every one of
    // them - unless two different lists ever collided on it, in which case a
    // video would take no figure at all. Half a remembered ranking is worse
    // than none, so the whole thing is dropped.
    for (var i = 0; i < ids.length; i++) if (kept.ids.indexOf(ids[i]) === -1) return null;
    // The server may have reordered the list since, so each video takes the
    // figure remembered for it rather than the one in its old position.
    return { at: kept.at, figures: ids.map(function (id) { return kept.figures[kept.ids.indexOf(id)]; }) };
  }

  // Studio only shows the whole ranking in a panel opened from the card, and
  // that panel will not open on a phone. Once the ranking holds engaged
  // figures it is handed to the dashboard script, which draws it as a card of
  // its own. The page is noted so a ranking from a video's analytics screen is
  // never drawn on the dashboard, and a list missing a title is not handed
  // over at all rather than drawn with a gap in it.
  function publishRanking(ranking, holder) {
    var primary = holder && holder.video && holder.video.externalVideoId;
    if (!primary) return;
    var rows = [];
    var newest = 0;
    for (var i = 0; i < ranking.entities.length; i++) {
      var item = ranking.entities[i];
      var id = item.entity.videoId;
      var title = videoTitles.get(id);
      if (typeof title !== 'string') { log('ranking not drawn on the dashboard, a video has no title'); return; }
      if (publishTimes.has(id)) newest = Math.max(newest, publishTimes.get(id));
      rows.push({ id: id, rank: item.rank, value: item.value.double, title: title });
    }
    document.documentElement.setAttribute('data-realview-ranking', JSON.stringify({
      path: location.pathname,
      video: primary,
      spanMs: newest ? Math.max(0, Date.now() - newest) : null,
      rows: rows
    }));
  }

  function convertRanking(ranking, holder, ctx) {
    var ids = ranking.entities.map(function (item) { return item.entity.videoId; });
    // The card can take three rounds - the video list, the hourly queries, and
    // the totals for anything they refused - and all three sit inside the one
    // watchdog covering the conversion. Each round is measured from here so
    // the last of them cannot be what makes the extension fault on its own card.
    var startedAt = Date.now();

    return fetchPublishTimes(ctx, ids).then(function (times) {
      // The whole card is made of one list of figures - the order, the places
      // that tie, the band beside it - so it is put together from one list
      // however that list was arrived at.
      function apply(figures, stale) {
        // The hour a window ends in is worth the minutes of it a video has
        // lived through, so a figure can arrive fractional, and Studio prints
        // these as text beside the card. Rounding before anything is sorted,
        // numbered or judged keeps the figure shown, the ties and the band all
        // describing the same numbers.
        figures = figures.map(function (figure) { return Math.round(figure); });

        ranking.entities.forEach(function (item, index) { item.value.double = figures[index]; });
        ranking.entities.sort(function (a, b) { return b.value.double - a.value.double; });
        ranking.entities.forEach(function (item) { item.rank = placeOf(item.value.double, figures); });
        applySnapshotComparison(holder, ids, figures);
        publishRanking(ranking, holder);

        // Putting remembered figures back must not make them look any newer
        // than they are, or a card could go on repeating them indefinitely.
        if (!stale) rememberRanking(ids, figures);

        log(stale ? 'ranking left as it last stood' : 'ranking rebuilt from engaged views', figures);
        return true;
      }

      // Everything that can stop the ranking being rebuilt - a publish-time
      // lookup that failed, a video that cannot be dated, a video no query
      // would answer for - ends here: the figures the card last really had,
      // if they are recent enough to still be worth showing.
      function remembered() {
        var kept = rememberedRanking(ids);
        if (!kept) return false;
        log('ranking could not be rebuilt; using the figures it had', describeAge(Date.now() - kept.at), 'ago');
        return apply(kept.figures, true);
      }

      if (!times) return remembered();

      // Every video has to be datable, or the list would mix spans and the
      // order would mean nothing.
      var missing = ids.filter(function (id) { return !times[id]; });
      if (missing.length) { log('ranking left alone,', missing.length, 'videos without a publish time'); return remembered(); }

      // The list covers the newest video's life so far, measured from each
      // video's own start - to the minute rather than rounded to the hour, so
      // every video is measured over exactly the same length of time.
      var now = Date.now();
      var newest = Math.max.apply(null, ids.map(function (id) { return times[id]; }));
      var age = now - newest;
      if (age <= 0) return false;

      var ends = ids.map(function (id) { return times[id] + age; });

      // Asking for one total over a window rounded out to whole hours froze
      // nine of the ten figures: their windows lie wholly in the past, so
      // nothing about them changed until the rounding grew by an hour and all
      // nine jumped at once. Hourly buckets instead, with the hour the window
      // ends inside counted by the minutes of it that the video has lived
      // through. Every bar then moves as the hour passes.
      function hourlyNode(id, index) {
        return {
          key: 'rv_rank_hours_' + index,
          value: {
            query: buildQuery({
              dimensions: [{ type: 'HOUR' }],
              range: {
                kind: 'hours',
                startMs: Math.floor(times[id] / HOUR_MS) * HOUR_MS,
                endMs: Math.ceil(ends[index] / HOUR_MS) * HOUR_MS
              },
              restricts: ctx.restricts.concat([{ dimension: { type: 'VIDEO' }, inValues: [id] }]),
              currency: ctx.currency
            })
          }
        };
      }

      // One total over the window rounded out to whole hours - what the server
      // will answer for a video it will not break down by hour, and for a
      // window too long to ask about hour by hour.
      function totalNode(id, index) {
        var start = Math.floor(times[id] / HOUR_MS) * HOUR_MS;
        var span = Math.ceil(age / HOUR_MS) * HOUR_MS;
        return {
          key: 'rv_rank_' + index,
          value: {
            query: buildQuery({
              dimensions: [{ type: 'VIDEO' }],
              range: { kind: 'hours', startMs: start, endMs: start + span },
              restricts: ctx.restricts.concat([{ dimension: { type: 'VIDEO' }, inValues: [id] }]),
              currency: ctx.currency,
              limit: 1
            })
          }
        };
      }

      function totalFigure(table, id) {
        if (!table) return null;
        if (!table.labels) return 0;
        for (var i = 0; i < table.labels.length; i++) if (String(table.labels[i]) === id) return Number(table.values[i]);
        return 0;
      }

      // The buckets run from the video's own hour, and no views exist before it
      // went up, so only the hour the window ends in is worth a share. For the
      // newest video that end is this moment, and the hour it is living through
      // counts whole.
      function hourlyFigure(table, endMs) {
        if (!table) return null;
        if (!table.labels) return 0;
        var buckets = [];
        for (var i = 0; i < table.labels.length; i++) {
          buckets.push({ startMs: Number(table.labels[i]), spanMs: HOUR_MS, value: Number(table.values[i]) });
        }
        return accruedBy(buckets, endMs, now);
      }

      function unanswered(figures) {
        var indexes = [];
        figures.forEach(function (figure, index) { if (figure === null) indexes.push(index); });
        return indexes;
      }

      // Beyond a fortnight the hourly buckets become too many to ask for ten
      // times over, so the whole-hour total stands as it always did.
      if (age > HOURLY_WINDOW_LIMIT_MS) {
        return runQueries(ctx, ids.map(totalNode), { noFallback: true }).then(function (results) {
          var figures = ids.map(function (id, index) { return totalFigure(results['rv_rank_' + index], id); });
          if (unanswered(figures).length) {
            log('ranking left alone, some videos had no answer');
            return remembered();
          }
          return apply(figures);
        });
      }

      return runQueries(ctx, ids.map(hourlyNode), { noFallback: true }).then(function (results) {
        var figures = ids.map(function (id, index) { return hourlyFigure(results['rv_rank_hours_' + index], ends[index]); });

        // A video the server will not break down by hour costs only its own
        // precision: it is asked for again as a single total, and only a video
        // that cannot be answered either way leaves the ranking alone.
        var refused = unanswered(figures);
        if (!refused.length) return apply(figures);

        // Two rounds have already gone by, and a third that ran past the
        // watchdog would have the extension fault on a card it was in the
        // middle of rebuilding. Whatever is left of that watchdog, less a
        // moment to put the answer together, is all this round may have; too
        // little to be worth sending and the card stands on what it remembers.
        var remaining = WATCHDOG_MS - 2000 - (Date.now() - startedAt);
        if (remaining < 1000) {
          log('no time left to ask for', refused.length, 'videos as totals');
          return remembered();
        }

        log('asking for', refused.length, 'videos as totals instead');
        var totals = refused.map(function (index) { return totalNode(ids[index], index); });
        return runQueries(ctx, totals, { noFallback: true, budgetMs: remaining }).then(function (fallback) {
          refused.forEach(function (index) {
            var figure = totalFigure(fallback['rv_rank_' + index], ids[index]);
            // That total covers the window rounded out to whole hours, which is
            // up to fifty-nine minutes more of this video's life than the other
            // nine were counted over - and the newest video is being counted to
            // the minute, so the two are not comparable as they stand. The
            // total is scaled back to the span they share, which assumes the
            // views fell evenly across the rounded window. That assumption is
            // only ever made for a video the server will not break down by
            // hour, which is the one case where there is nothing better to go
            // on; a ranking asked for as totals throughout rounds every video
            // the same way and needs none of it.
            figures[index] = figure === null ? null : figure * (age / (Math.ceil(age / HOUR_MS) * HOUR_MS));
          });
          if (unanswered(figures).length) {
            log('ranking left alone, some videos had no answer');
            return remembered();
          }
          return apply(figures);
        });
      });
    }).catch(function (error) {
      log('ranking left alone', error);
      return false;
    });
  }

  /* ------------------------------------------- the content tab's video list */

  // The video list reports a lifetime count per video and exposes no engaged
  // figure at all, so each page of it is looked up by video id.
  function convertVideoList(payload, ctx) {
    var videos = payload.videos;
    if (!Array.isArray(videos) || videos.length === 0) return Promise.resolve(false);

    var ids = [];
    videos.forEach(function (video) {
      if (video && video.videoId && (video.publicMetrics || video.metrics)) ids.push(video.videoId);
    });
    if (ids.length === 0) return Promise.resolve(false);

    var channelId = ctx.channelId || (videos[0] && videos[0].channelId);
    var restricts = [];
    if (channelId) restricts.push({ dimension: { type: 'USER' }, inValues: [channelId] });
    restricts.push({ dimension: { type: 'VIDEO' }, inValues: ids });

    var node = {
      key: 'rv_lifetime',
      value: {
        query: buildQuery({
          dimensions: [{ type: 'VIDEO' }],
          range: { kind: 'days', inclusiveStart: 20050101, exclusiveEnd: toDateId(Date.now() + DAY_MS, 0) },
          restricts: restricts,
          currency: ctx.currency,
          limit: ids.length
        })
      }
    };

    return runQueries(ctx, [node]).then(function (results) {
      var table = results.rv_lifetime;
      if (!table || !table.labels) return false;

      var byId = {};
      for (var i = 0; i < table.labels.length; i++) byId[table.labels[i]] = String(table.values[i]);

      var changed = false;
      videos.forEach(function (video) {
        if (!video || !Object.prototype.hasOwnProperty.call(byId, video.videoId)) return;
        var engaged = byId[video.videoId];
        if (video.publicMetrics) {
          if (video.publicMetrics.viewCount !== undefined) video.publicMetrics.viewCount = engaged;
          if (video.publicMetrics.externalViewCount !== undefined) video.publicMetrics.externalViewCount = engaged;
          changed = true;
        }
        if (video.metrics && video.metrics.viewCount !== undefined) {
          video.metrics.viewCount = engaged;
          changed = true;
        }
      });

      if (changed) markConverted('videolist');
      log('video list converted', { videos: ids.length, changed: changed });
      return changed;
    });
  }

  /* ------------------------------------------------------------- proxying */

  // A dashboard request describes its own period inside the queries it carries.
  function dashboardContext(xhr, requestBody) {
    var parsed;
    try { parsed = JSON.parse(requestBody); } catch (e) { return null; }
    if (!parsed.context) return null;

    var channelId = null;
    var currency = 'USD';
    var range = null;

    (function walk(node, depth) {
      if (depth > 14 || node === null || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        for (var i = 0; i < node.length; i++) walk(node[i], depth + 1);
        return;
      }
      if (!channelId && typeof node.externalChannelId === 'string') channelId = node.externalChannelId;
      if (!channelId && typeof node.channelId === 'string') channelId = node.channelId;
      if (typeof node.currency === 'string') currency = node.currency;
      if (!range && node.dateIdRange && node.dateIdRange.inclusiveStart && node.dateIdRange.exclusiveEnd) {
        range = dayRange(dateIdToMs(node.dateIdRange.inclusiveStart), dateIdToMs(node.dateIdRange.exclusiveEnd), 0);
      }
      var keys = Object.keys(node);
      for (var k = 0; k < keys.length; k++) walk(node[keys[k]], depth + 1);
    })(parsed, 0);

    // Without a channel to restrict by there is nothing to look up, but the
    // metric swap still applies, so a context is returned either way.
    return {
      context: parsed.context,
      headers: xhr.__realViewHeaders || {},
      currency: currency,
      offsetSecs: 0,
      channelId: channelId,
      restricts: channelId ? [{ dimension: { type: 'USER' }, inValues: [channelId] }] : [],
      range: range
    };
  }

  // Puts the worked-out range where the server would have put its own, and
  // points it at the engaged figure the rest of the response now carries.
  function applyTypical(payload, stats) {
    var current = null;
    var column = null;

    (function walk(node, depth) {
      if (depth > 14 || node === null || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        for (var i = 0; i < node.length; i++) walk(node[i], depth + 1);
        return;
      }
      // The period's engaged total, as already substituted elsewhere.
      if (current === null && Array.isArray(node.metricColumns) && !node.dimensionColumns) {
        for (var c = 0; c < node.metricColumns.length; c++) {
          var entry = node.metricColumns[c];
          if (entry && entry.metric && entry.metric.type === SOURCE_METRIC && entry.counts && entry.counts.values.length) {
            current = Number(entry.counts.values[0]);
          }
        }
      }
      if (node.getTypicalPerformance && node.getTypicalPerformance.result) {
        var columns = node.getTypicalPerformance.result.metricColumns || [];
        for (var m = 0; m < columns.length; m++) {
          var candidate = columns[m];
          var type = candidate.metric && candidate.metric.metric && candidate.metric.metric.type;
          if (type === SOURCE_METRIC) column = candidate;
        }
      }
      var keys = Object.keys(node);
      for (var k = 0; k < keys.length; k++) walk(node[keys[k]], depth + 1);
    })(payload, 0);

    if (!column) return false;
    column.stats = [stats];
    if (current !== null) column.currentValue = { column: { type: SOURCE_METRIC }, values: [{ double: current }] };
    return true;
  }

  function requestContext(xhr, requestBody) {
    var parsed;
    try { parsed = JSON.parse(requestBody); } catch (e) { return null; }
    if (!parsed.context) return null;

    var config = parsed.screenConfig || {};
    var entity = config.entity || {};
    return {
      context: parsed.context,
      headers: xhr.__realViewHeaders || {},
      currency: config.currency || 'USD',
      offsetSecs: typeof config.timeZoneOffsetSecs === 'number' ? config.timeZoneOffsetSecs : 0,
      entity: entity,
      channelId: entity.channelId || null,
      restricts: entityRestricts(entity) || [],
      timePeriod: config.timePeriod || null,
      range: null
    };
  }

  // Completes a request by hand once its payload has been rewritten, walking
  // the same state sequence the platform would have.
  function deliver(xhr, source, text) {
    if (xhr.__realViewDelivered) return;
    xhr.__realViewDelivered = true;

    var responseValue = text;
    if (xhr.responseType === 'json') {
      try { responseValue = JSON.parse(text); } catch (e) { responseValue = null; }
    } else if (xhr.responseType && xhr.responseType !== 'text') {
      responseValue = source.response;
    }

    var props = {
      status: source.status,
      statusText: source.statusText,
      responseURL: source.responseURL,
      response: responseValue
    };
    // responseText is supplied whatever the response type asked for. A real
    // XMLHttpRequest refuses to hand it over for a json response, but a reader
    // that asks for it anyway should get the body rather than an empty string.
    props.responseText = text;

    function define(name, value) {
      try { Object.defineProperty(xhr, name, { configurable: true, value: value }); } catch (e) {}
    }

    Object.keys(props).forEach(function (key) { define(key, props[key]); });
    xhr.getAllResponseHeaders = function () { return nativeGetAllResponseHeaders.call(source); };
    xhr.getResponseHeader = function (name) { return nativeGetResponseHeader.call(source, name); };

    var size = typeof text === 'string' ? text.length : 0;
    function fire(type, event) { try { xhr.dispatchEvent(event || new Event(type)); } catch (e) {} }

    // Only the finished state is announced. Reporting the intermediate states
    // as well would hand the whole body to a reader that accumulates chunks,
    // and it would count the payload twice.
    define('readyState', 4);
    fire('readystatechange');
    fire('load', new ProgressEvent('load', { lengthComputable: true, loaded: size, total: size }));
    fire('loadend', new ProgressEvent('loadend', { lengthComputable: true, loaded: size, total: size }));
  }

  function relay(xhr, source) {
    var text = '';
    try { text = source.responseText; } catch (e) { text = ''; }
    deliver(xhr, source, text);
  }

  // Runs the real request on a second object, rewrites what comes back, and
  // completes the caller's request with the result. Any failure at all falls
  // back to the untouched response.
  function proxy(xhr, body, rewriteBody, convert) {
    var ctx = (convert.context || requestContext)(xhr, body);
    if (!ctx) { nativeSend.call(xhr, body); return; }

    var prefetch = null;
    if (convert.prefetch) {
      try { prefetch = convert.prefetch(ctx); } catch (e) { log('prefetch failed', e); }
    }

    var source = new XMLHttpRequest();
    xhr.__realViewSource = source;
    nativeOpen.call(source, xhr.__realViewMethod || 'POST', xhr.__realViewUrl, true);
    Object.keys(ctx.headers).forEach(function (name) {
      try { nativeSetRequestHeader.call(source, name, ctx.headers[name]); } catch (e) {}
    });
    source.withCredentials = true;

    source.onload = function () {
      var text = source.responseText;

      // The response is in, so from here the only thing that could still delay
      // the caller is this extension. Guarantee an answer either way.
      setTimeout(function () {
        if (xhr.__realViewDelivered) return;
        fault('conversion never finished');
        relay(xhr, source);
      }, WATCHDOG_MS);

      if (source.status !== 200) { relay(xhr, source); return; }

      var payload;
      try { payload = JSON.parse(text); } catch (e) { relay(xhr, source); return; }

      var work;
      try { work = convert.run(payload, ctx, prefetch); } catch (e) { fault('conversion threw: ' + e); relay(xhr, source); return; }

      work.then(function (changed) {
        deliver(xhr, source, changed ? JSON.stringify(payload) : text);
      }).catch(function (error) {
        fault('conversion failed: ' + error);
        relay(xhr, source);
      });
    };

    // A transport failure is handed on as-is so Studio's own retry and error
    // handling behave exactly as they would without the extension.
    source.onerror = function () { relay(xhr, source); };
    source.ontimeout = function () { relay(xhr, source); };

    // Whatever happens above, the caller is completed. Without this a single
    // unforeseen failure anywhere in the conversion would leave a Studio screen
    // waiting for a response that never arrives.
    setTimeout(function () {
      if (xhr.__realViewDelivered) return;
      if (source.readyState === 4) { fault('watchdog had to deliver the untouched response'); relay(xhr, source); return; }
      log('watchdog: the request itself is still outstanding, leaving it alone');
    }, WATCHDOG_MS);

    nativeSend.call(source, rewriteBody ? rewriteBody(body, ctx) : body);
  }

  /* --------------------------------------------------------- entry points */

  // Swaps the metric a request asks for, but never inside a typical performance
  // query. The server models a typical range for raw views only - asking it for
  // the engaged one comes back empty - so that query is left as Studio wrote it
  // and its views figures are replaced afterwards with a range worked out here.
  function swapRequestedMetric(text) {
    var parsed;
    try { parsed = JSON.parse(text); } catch (e) { return text; }

    var swapped = 0;
    (function walk(node, depth, inTypical) {
      if (depth > 14 || node === null || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        for (var i = 0; i < node.length; i++) {
          if (node[i] === SOURCE_METRIC && !inTypical) { node[i] = TARGET_METRIC; swapped++; }
          else walk(node[i], depth + 1, inTypical);
        }
        return;
      }
      Object.keys(node).forEach(function (key) {
        var typical = inTypical || key === 'getTypicalPerformance';
        if (node[key] === SOURCE_METRIC && !typical) { node[key] = TARGET_METRIC; swapped++; }
        else walk(node[key], depth + 1, typical);
      });
    })(parsed, 0, false);

    if (!swapped) return text;
    return JSON.stringify(parsed);
  }

  // The channel's own engaged history stands in for the typical range the server
  // will not calculate: the same number of days, over each of the preceding
  // periods, gives a middle value and a band to compare today's figure against.
  var TYPICAL_PERIODS = 8;
  // Beyond this the hourly buckets become too many to ask for in one go.
  var HOURLY_WINDOW_LIMIT_MS = 14 * DAY_MS;

  function typicalHistoryNode(key, ctx, range) {
    if (!ctx.restricts.length || range.kind !== 'days') return null;
    var span = range.endMs - range.startMs;
    var history = dayRange(range.startMs - TYPICAL_PERIODS * span, range.startMs, ctx.offsetSecs);
    return {
      key: key,
      value: { query: buildQuery({ dimensions: [{ type: 'DAY' }], range: history, restricts: ctx.restricts, currency: ctx.currency }) }
    };
  }

  // Reduces a run of daily figures into the middle value and band of the
  // periods before this one.
  function typicalFromHistory(table, ctx, range) {
    if (!table || !table.labels) return null;
    var span = range.endMs - range.startMs;
    {

      var byDate = {};
      for (var i = 0; i < table.labels.length; i++) byDate[String(table.labels[i])] = Number(table.values[i]);

      // Total each preceding period, walking backwards a period at a time.
      var totals = [];
      for (var p = 1; p <= TYPICAL_PERIODS; p++) {
        var periodStart = range.startMs - p * span;
        var total = 0;
        var counted = 0;
        for (var ms = periodStart; ms < periodStart + span; ms += DAY_MS) {
          var id = String(toDateId(ms, ctx.offsetSecs));
          if (Object.prototype.hasOwnProperty.call(byDate, id)) { total += byDate[id]; counted++; }
        }
        if (counted) totals.push(total);
      }

      if (totals.length < 4) return null;
      totals.sort(function (a, b) { return a - b; });

      function percentile(fraction) {
        var position = (totals.length - 1) * fraction;
        var low = Math.floor(position);
        var high = Math.ceil(position);
        return totals[low] + (totals[high] - totals[low]) * (position - low);
      }

      var typical = Math.round(percentile(0.5));
      var lower = Math.round(percentile(0.25));
      var upper = Math.round(percentile(0.75));
      if (lower === upper) { lower = Math.min(lower, typical); upper = Math.max(upper, typical); }

      log('typical range worked out from', totals.length, 'periods', { typical: typical, lower: lower, upper: upper });
      return { typicalValue: typical, typicalRange: { lowerBound: lower, upperBound: upper } };
    }
  }

  function computeTypical(ctx, range) {
    var node = typicalHistoryNode('rv_typical', ctx, range);
    if (!node) return Promise.resolve(null);
    return runQueries(ctx, [node]).then(function (results) {
      return typicalFromHistory(results.rv_typical, ctx, range);
    });
  }

  function restoreMetric(text) {
    return text.split('"' + TARGET_METRIC + '"').join('"' + SOURCE_METRIC + '"');
  }

  // The audience screen asks for itself without naming a period: the request
  // carries only the channel, and the response states which period was chosen.
  // Without this the screen has no range and every table on it stays raw.
  function payloadTimePeriod(payload) {
    var found = null;
    (function walk(node, depth) {
      if (found || depth > 14 || node === null || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        for (var i = 0; i < node.length; i++) walk(node[i], depth + 1);
        return;
      }
      if (node.selectedTimePeriod && typeof node.selectedTimePeriod.timePeriodType === 'string') {
        found = node.selectedTimePeriod;
        return;
      }
      var keys = Object.keys(node);
      for (var k = 0; k < keys.length && !found; k++) walk(node[keys[k]], depth + 1);
    })(payload, 0);
    return found;
  }

  var analyticsConverter = {
    // The screen's period is known before its response arrives, so the engaged
    // figures for the headline card are requested at the same time rather than
    // afterwards. Anything the guess misses is filled in later.
    prefetch: function (ctx) {
      var range = periodRange(ctx.timePeriod, ctx.offsetSecs);
      if (!range || !ctx.restricts.length) return null;
      ctx.range = range;
      var nodes = [
        { key: 'rv_total_0', value: { query: buildQuery({ dimensions: [], range: range, restricts: ctx.restricts, currency: ctx.currency }) } },
        { key: 'rv_series_0', value: { query: buildQuery({ dimensions: [{ type: 'DAY' }], range: range, restricts: ctx.restricts, currency: ctx.currency }) } },
        { key: 'rv_prev_0', value: { query: buildQuery({ dimensions: [], range: previousRange(range, ctx.offsetSecs), restricts: ctx.restricts, currency: ctx.currency }) } }
      ];
      var guessed = typicalHistoryNode('rv_typical_0', ctx, range);
      if (guessed) nodes.push(guessed);
      // Nothing is returned: this only warms the cache, so whichever of these
      // the screen turns out to need is already answered or on its way.
      runQueries(ctx, nodes).catch(function () {});
      return null;
    },
    run: function (payload, ctx) {
      // The response states the dates it actually covers, which settles any
      // disagreement with the range that was guessed from the request. A guess
      // that turns out wrong is discarded rather than used.
      var probe = collectTargets(payload);
      var answered = probe.headline.length
        ? seriesRange(probe.headline[0].mainSeries && probe.headline[0].mainSeries.datums, ctx.offsetSecs)
        : null;

      ctx.range = answered || periodRange(ctx.timePeriod, ctx.offsetSecs) || ctx.range ||
        periodRange(payloadTimePeriod(payload), ctx.offsetSecs);

      return convertAnalytics(payload, ctx);
    }
  };

  // The card request already returns engaged figures for everything except its
  // realtime card, so there is nothing worth guessing ahead of time.
  var cardsConverter = { run: analyticsConverter.run };

  var dashboardConverter = {
    context: dashboardContext,
    prefetch: function (ctx) {
      if (ctx && ctx.range) computeTypical(ctx, ctx.range).then(function (stats) { ctx.typical = stats; }).catch(function () {});
      return null;
    },
    run: function (payload, ctx) {
      // The queries were asked for the engaged metric, so the answer names it;
      // the caller's own bookkeeping expects the name it asked with.
      renameMetricDeeply(payload, TARGET_METRIC, SOURCE_METRIC);

      // Those columns were answered with the engaged metric and renamed back,
      // so they hold engaged figures even though they carry the old name.
      ctx.preConverted = metricColumnsNamed(payload, SOURCE_METRIC);
      if (ctx.typical) applyTypical(payload, ctx.typical);
      markConverted('dashboard');

      return convertAnalytics(payload, ctx).then(function () { return true; });
    }
  };

  function metricColumnsNamed(payload, type) {
    var found = [];
    (function walk(node, depth) {
      if (depth > 16 || node === null || typeof node !== 'object') return;
      if (Array.isArray(node)) { for (var i = 0; i < node.length; i++) walk(node[i], depth + 1); return; }
      if (Array.isArray(node.metricColumns)) {
        node.metricColumns.forEach(function (column) {
          if (column && column.metric && column.metric.type === type) found.push(column);
        });
      }
      Object.keys(node).forEach(function (key) { walk(node[key], depth + 1); });
    })(payload, 0);
    return found;
  }

  function renameMetricDeeply(node, from, to) {
    if (node === null || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (var i = 0; i < node.length; i++) {
        if (node[i] === from) node[i] = to;
        else renameMetricDeeply(node[i], from, to);
      }
      return;
    }
    Object.keys(node).forEach(function (key) {
      if (node[key] === from) node[key] = to;
      else renameMetricDeeply(node[key], from, to);
    });
  }

  var videoListConverter = {
    run: function (payload, ctx) { return convertVideoList(payload, ctx); }
  };

  function isVideoListUrl(url) {
    for (var i = 0; i < VIDEO_LIST_PATHS.length; i++) if (url.indexOf(VIDEO_LIST_PATHS[i]) !== -1) return true;
    return false;
  }

  /* ------------------------------------------- the Insights overview pages */

  // Studio's Insights overview - a channel's or a video's page at
  // /analytics/hub_overview - is not built from the analytics endpoints at all.
  // It arrives ready to draw from youtubei/v1/browse, requested with fetch: each
  // card is a view model holding its figures as text already formatted, its
  // chart as a list of points, and a hover card per point. Nothing in it names
  // a metric to swap, so a card is recognised by what it is and rebuilt whole:
  // the engaged figures are fetched from join exactly as for a screen, then the
  // text, the points, the axis and the hover cards are all written again from
  // them. The cards refresh themselves through the same address, so a refresh
  // is converted the same way as the first load.
  var BROWSE_PATH = '/youtubei/v1/browse';
  // Every card on these pages carries an id holding this, and no other browse
  // response does, so anything else is handed back without being parsed.
  var HUB_MARKER = 'analytics_hub';
  // The realtime cards give up on their own refresh after fifteen seconds, so
  // a conversion that has not finished well inside that is abandoned.
  var HUB_DEADLINE_MS = 12000;
  var HUB_WALK_DEPTH = 80;
  // The periods a card names in the link it opens, in days.
  var HUB_PERIOD_DAYS = { week: 7, '4_weeks': 28, quarter: 90, year: 365 };
  // The kinds of content a channel's views are split into, as the analytics
  // backend names them.
  var HUB_CONTENT_TYPES = ['VIDEO_ON_DEMAND', 'SHORTS', 'LIVE_STREAM'];
  var HUB_REALTIME_HOURS = 48;

  var HUB_ICONS = {
    up: 'YTICON_FILL_ARROW_UP_CIRCLE_S24',
    down: 'YTICON_FILL_ARROW_DOWN_CIRCLE_S24',
    typical: 'YTICON_OUTLINE_CHECK_CIRCLE_S24'
  };

  function hubCards(payload) {
    var cards = [];
    (function walk(node, depth) {
      if (depth > HUB_WALK_DEPTH || node === null || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        for (var i = 0; i < node.length; i++) walk(node[i], depth + 1);
        return;
      }
      if (node.cardViewModel && typeof node.cardViewModel === 'object') cards.push(node.cardViewModel);
      var keys = Object.keys(node);
      for (var k = 0; k < keys.length; k++) walk(node[keys[k]], depth + 1);
    })(payload, 0);
    return cards;
  }

  // Every object stored under one property name inside a card, in the order
  // the card lists them. A chart repeats the card's own kinds of object once
  // per point, in the cards it shows on hover, so a search for what the card
  // itself says can be told to stay out of the charts.
  function hubFind(root, name, outsideCharts) {
    var found = [];
    (function walk(node, depth) {
      if (depth > HUB_WALK_DEPTH || node === null || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        for (var i = 0; i < node.length; i++) walk(node[i], depth + 1);
        return;
      }
      var keys = Object.keys(node);
      for (var k = 0; k < keys.length; k++) {
        var value = node[keys[k]];
        if (keys[k] === name && value && typeof value === 'object' && !Array.isArray(value)) found.push(value);
        if (outsideCharts && /ChartViewModel$/.test(keys[k])) continue;
        walk(value, depth + 1);
      }
    })(root, 0);
    return found;
  }

  // A card says what it shows in the link it opens when clicked: the entity,
  // the metric and the period all travel there as plain names, in whatever
  // language the page is written in.
  function hubParams(card) {
    var tap = card.rendererContext && card.rendererContext.commandContext && card.rendererContext.commandContext.onTap;
    var command = tap && tap.innertubeCommand && tap.innertubeCommand.studioWebNavigationCommand;
    if (!command || !Array.isArray(command.routeParams)) return null;
    var params = {};
    command.routeParams.forEach(function (pair) {
      if (pair && typeof pair.key === 'string') params[pair.key] = pair.value;
    });
    return params;
  }

  function hubEntity(params) {
    if (!params) return null;
    if (params.entity_type === 'VIDEO') {
      var videoId = params.entity_id || params.videoId;
      return videoId ? { videoId: videoId } : null;
    }
    if (params.entity_type === 'CHANNEL' || params.entity_type === undefined) {
      var channelId = params.entity_id || params.channelId;
      return channelId ? { channelId: channelId } : null;
    }
    return null;
  }

  // A row naming a video links to that video's own page.
  function hubItemVideoId(item) {
    var tap = item.rendererContext && item.rendererContext.commandContext && item.rendererContext.commandContext.onTap;
    var browse = tap && tap.innertubeCommand && tap.innertubeCommand.browseEndpoint;
    var base = browse && browse.canonicalBaseUrl;
    var match = typeof base === 'string' ? base.match(/^\/video\/([\w-]{11})\//) : null;
    return match ? match[1] : null;
  }

  // The rows of a list card, with the array that holds them, so they can be
  // put back in a different order.
  function hubListRows(card) {
    var holder = null;
    (function walk(node, depth) {
      if (holder || depth > HUB_WALK_DEPTH || node === null || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        if (node.some(function (entry) { return entry && entry.listItemViewModel; })) { holder = node; return; }
        for (var i = 0; i < node.length; i++) walk(node[i], depth + 1);
        return;
      }
      var keys = Object.keys(node);
      for (var k = 0; k < keys.length; k++) walk(node[keys[k]], depth + 1);
    })(card.bodyContent, 0);
    if (!holder) return null;

    var rows = [];
    holder.forEach(function (entry, slot) {
      if (entry && entry.listItemViewModel) rows.push({ slot: slot, item: entry.listItemViewModel });
    });
    return { holder: holder, rows: rows };
  }

  // Text arrives with the length of each styled run beside it, so a figure of
  // a different length has to move the run's end along with it.
  function hubSetText(holder, text) {
    if (!holder || typeof holder.content !== 'string') return;
    var before = holder.content.length;
    holder.content = text;
    var runs = holder.styleRuns;
    if (Array.isArray(runs) && runs.length === 1 && runs[0] && runs[0].startIndex === 0 && runs[0].length === before) {
      runs[0].length = text.length;
    }
  }

  // Only ever applied to a label of a card whose figures were replaced, never
  // to a video's title.
  function hubRewordText(text) {
    if (typeof text !== 'string' || /engaged\s+views/i.test(text)) return text;
    return text.replace(/\b([Vv])iews\b/, function (word, first) {
      return first === 'V' ? 'Engaged views' : 'engaged views';
    });
  }

  function hubReword(holder) {
    if (!holder || typeof holder.content !== 'string') return;
    var next = hubRewordText(holder.content);
    if (next !== holder.content) hubSetText(holder, next);
  }

  // Studio writes a figure either in full - "113,196" - or shortened to one
  // decimal - "837.0K" - depending on where it stands, and the figure being
  // replaced says which: digits and separators alone mean in full.
  function hubStyle(text) {
    return /^[\s\d.,'’  ٫٬]*$/.test(String(text)) ? 'full' : 'compact';
  }

  function hubFormat(value, style, locale) {
    var number = Math.round(value);
    // Studio cuts the decimal off rather than rounding it: 3,954 reads "3.9K".
    var options = style === 'compact' && Math.abs(number) >= 1000
      ? { notation: 'compact', minimumFractionDigits: 1, maximumFractionDigits: 1, roundingMode: 'trunc' }
      : {};
    try { return new Intl.NumberFormat(locale || undefined, options).format(number); }
    catch (e) {
      try { return new Intl.NumberFormat(undefined, options).format(number); }
      catch (again) { return String(number); }
    }
  }

  function hubLocale(ctx) {
    var client = ctx && ctx.context && ctx.context.client;
    if (client && typeof client.hl === 'string' && client.hl) return client.hl;
    return document.documentElement.getAttribute('lang') || null;
  }

  // The charts count days in the analytics time zone and mark each one at its
  // own midnight, so the mark itself says how far that zone stood from UTC on
  // that day - which also carries it across a change of clocks.
  function hubDayOffsetSecs(ms) {
    var into = ((ms % DAY_MS) + DAY_MS) % DAY_MS;
    return (into <= DAY_MS / 2 ? -into : DAY_MS - into) / 1000;
  }

  // A chart that does not start on a midnight says nothing about the zone, so
  // it is asked for: analytics days are Pacific days.
  function hubZoneOffsetSecs(ms) {
    try {
      var parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', timeZoneName: 'shortOffset' }).formatToParts(new Date(ms));
      for (var i = 0; i < parts.length; i++) {
        if (parts[i].type !== 'timeZoneName') continue;
        var match = parts[i].value.match(/([+-])(\d{1,2})(?::(\d{2}))?/);
        if (match) return (match[1] === '-' ? -1 : 1) * (Number(match[2]) * 3600 + Number(match[3] || 0) * 60);
      }
    } catch (e) { /* fall through to the usual offset */ }
    return -8 * 3600;
  }

  // The axis keeps as many marks as Studio drew and spaces them to hold the
  // tallest point, each step rounded up to two figures as Studio's own are.
  function hubNiceStep(raw) {
    if (!(raw > 1)) return 1;
    var unit = Math.max(1, Math.pow(10, Math.floor(Math.log10(raw)) - 1));
    return Math.ceil(raw / unit - 1e-9) * unit;
  }

  function hubRescaleAxis(axis, tallest, locale) {
    var ticks = axis && axis.ticks;
    if (!Array.isArray(ticks) || ticks.length < 2) return;
    var style = 'full';
    ticks.forEach(function (tick) {
      if (tick && typeof tick.label === 'string' && hubStyle(tick.label) === 'compact') style = 'compact';
    });
    var step = hubNiceStep(tallest / (ticks.length - 1));
    ticks.forEach(function (tick, index) {
      if (!tick) return;
      tick.value = step * index;
      tick.label = hubFormat(step * index, style, locale);
    });
  }

  // Each point has a card shown on hover, holding the same figure as text and
  // again in the description read out for it.
  function hubRewriteHovercards(chart, valueAt, locale) {
    if (!Array.isArray(chart.dataHovercards)) return;
    chart.dataHovercards.forEach(function (entry) {
      if (!entry) return;
      var value = valueAt(entry.domainValue);
      if (value === undefined) return;
      var model = entry.hovercard && entry.hovercard.hoverCardViewModel;
      var metric = model && model.metric && model.metric.simpleMetricViewModel;
      var holder = metric && metric.value;
      if (!holder || typeof holder.content !== 'string') return;

      var before = holder.content;
      var after = hubFormat(value, hubStyle(before), locale);
      hubSetText(holder, after);
      if (typeof entry.accessibilityLabel === 'string') {
        var label = entry.accessibilityLabel;
        if (before && label.slice(-before.length) === before) label = label.slice(0, label.length - before.length) + after;
        entry.accessibilityLabel = hubRewordText(label);
      }
    });
  }

  // The figure a card states for its chart, as opposed to the ones inside the
  // chart's hover cards. It is told by where it stands and not by its size:
  // the overview writes it large, the Content tab medium, and the small tiles
  // beside a tab's main card small.
  function hubHeadlineMetric(card) {
    var metrics = hubFind(card.bodyContent, 'simpleMetricViewModel', true);
    for (var i = 0; i < metrics.length; i++) {
      var value = metrics[i].value;
      if (value && typeof value.content === 'string' && /\d/.test(value.content)) return metrics[i];
    }
    return null;
  }

  // A card can be narrowed to one kind of content - the Videos, Shorts and
  // Live views of the Content tab are - and says so in the link it opens. The
  // engaged figures have to be asked for with the same narrowing, or the card
  // would be filled with the whole channel's. Gives nothing to add for a card
  // that is not narrowed, and null for a narrowing this does not know how to
  // ask for, in which case the card is left raw.
  function hubFilterRestricts(params) {
    if (!params || !params.ur_dimensions) return [];
    if (params.ur_dimensions !== 'CREATOR_CONTENT_TYPE') return null;
    if (params.ur_inclusive_starts || params.ur_exclusive_ends) return null;
    var values = String(params.ur_values || '').split(',').map(function (value) {
      return value.trim().replace(/^'(.*)'$/, '$1');
    }).filter(Boolean);
    if (!values.length) return null;
    for (var i = 0; i < values.length; i++) if (!/^[A-Z_]+$/.test(values[i])) return null;
    return [{ dimension: { type: 'CREATOR_CONTENT_TYPE' }, inValues: values }];
  }

  function hubHeader(card) {
    return (card.topContent && card.topContent.sectionHeaderViewModel) || null;
  }

  // A point with nothing counted on it arrives with no figure at all rather
  // than a nought, as the days before a channel's first view do.
  function hubSeriesPoints(series) {
    var points = series && series.dataPoints;
    if (!Array.isArray(points) || !points.length) return null;
    for (var i = 0; i < points.length; i++) {
      if (!points[i] || typeof points[i].domain !== 'number') return null;
      if (points[i].measure !== undefined && typeof points[i].measure !== 'number') return null;
    }
    return points;
  }

  function hubPoints(chart) {
    if (!chart || !Array.isArray(chart.series) || chart.series.length !== 1) return null;
    return hubSeriesPoints(chart.series[0]);
  }

  function hubSetMeasure(point, value) {
    if (point.measure === undefined && !value) return;
    point.measure = value;
  }

  // The days a chart with a point a day covers, each point on its own
  // midnight, or null for a chart drawn any other way - by the week, say -
  // whose points a day's figure would not fill.
  function hubDailyRange(points) {
    var dateIds = points.map(function (point) { return toDateId(point.domain, hubDayOffsetSecs(point.domain)); });
    for (var d = 1; d < dateIds.length; d++) {
      if (dateIds[d] <= dateIds[d - 1]) return null;
      var step = points[d].domain - points[d - 1].domain;
      if (step < DAY_MS - HOUR_MS || step > DAY_MS + HOUR_MS) return null;
    }
    var first = points[0].domain;
    var last = points[points.length - 1].domain;
    return {
      dateIds: dateIds,
      range: {
        kind: 'days',
        startMs: first,
        endMs: last + DAY_MS,
        inclusiveStart: dateIds[0],
        exclusiveEnd: toDateId(last + DAY_MS, hubDayOffsetSecs(last))
      }
    };
  }

  // Which kind of content each line of a by-content-type chart stands for.
  // The lines carry only a translated name, so each is placed by the figures
  // it draws: the raw views of every kind are asked for alongside the engaged
  // ones, and a line belongs to the kind whose raw days it matches. Gives the
  // kind for each line in turn, or null where a line matches none or could be
  // either of two, and the card is then left raw.
  function hubMatchSeries(drawn, rawByType) {
    var types = Object.keys(rawByType);
    if (drawn.length > types.length) return null;
    function total(values) { return values.reduce(function (a, b) { return a + b; }, 0); }
    function apart(a, b) {
      var sum = 0;
      for (var i = 0; i < a.length; i++) sum += Math.abs(a[i] - (b[i] || 0));
      return sum;
    }
    var pairs = [];
    drawn.forEach(function (values, index) {
      // A day still being counted can move a little between Studio's answer
      // and this one.
      var allowed = Math.max(1, total(values) * 0.02);
      types.forEach(function (type) {
        pairs.push({ index: index, type: type, apart: apart(values, rawByType[type]), allowed: allowed, total: total(values) });
      });
    });
    pairs.sort(function (a, b) { return a.apart - b.apart; });

    var matched = [];
    var taken = {};
    var placed = 0;
    for (var p = 0; p < pairs.length; p++) {
      var pair = pairs[p];
      if (matched[pair.index] !== undefined) {
        // A second kind this close to a line that drew something leaves no
        // telling which of the two it is.
        if (pair.total > 0 && pair.apart <= pair.allowed) return null;
        continue;
      }
      if (taken[pair.type] || pair.apart > pair.allowed) continue;
      matched[pair.index] = pair.type;
      taken[pair.type] = true;
      placed++;
    }
    return placed === drawn.length ? matched : null;
  }

  // What a card is, judged by its shape and by the metric its link names.
  // Anything this cannot place is left exactly as Studio sent it.
  function hubKind(card, params) {
    var id = String(card.accessibilityId || '');
    var line = hubFind(card.bodyContent, 'lineChartViewModel')[0];
    var bar = hubFind(card.bodyContent, 'barChartViewModel')[0];
    if (line && params && params.metric === SOURCE_METRIC) {
      if (Array.isArray(line.series) && line.series.length > 1) {
        // Several lines are the same views split some way, and only a split
        // by kind of content can be asked for again.
        return params.dimension === 'CREATOR_CONTENT_TYPE' ? { kind: 'split', chart: line } : null;
      }
      return { kind: 'metric', chart: line };
    }
    if (bar && /realtime_views/.test(id)) return { kind: 'realtime', chart: bar };
    if (line || bar) return null;
    if (/realtime_top_content/.test(id)) return { kind: 'realtimeList' };
    if (/latest_video_snapshot/.test(id)) return { kind: 'snapshot' };
    if (params && params.metric === SOURCE_METRIC && params.dimension === 'VIDEO') return { kind: 'topList' };
    return null;
  }

  function hubEntityKey(entity) {
    return entity.videoId ? 'v:' + entity.videoId : 'c:' + entity.channelId;
  }

  function planHub(payload, ctx) {
    var cards = hubCards(payload);
    var nodes = [];
    var plans = [];
    var described = [];
    var pageEntity = null;
    var realtimeWindow = null;
    var periodRanges = {};
    var dated = [];
    var now = Date.now();

    cards.forEach(function (card) {
      var params = hubParams(card);
      var entity = hubEntity(params);
      if (entity && !pageEntity) pageEntity = entity;
      described.push({ card: card, params: params, entity: entity, shape: hubKind(card, params) });
    });

    function query(key, options) {
      nodes.push({ key: key, value: { query: buildQuery(options) } });
      return key;
    }

    // The charts go first: the lists beside them cover the window a chart
    // states outright, which is better than working it out from a name.
    described.forEach(function (entry, index) {
      var shape = entry.shape;
      if (!shape || !shape.chart || !entry.entity) return;
      var restricts = entityRestricts(entry.entity);
      var narrowed = hubFilterRestricts(entry.params);
      if (!restricts) return;
      if (!narrowed) { log('insights: left raw, a card narrowed in a way this cannot ask for: ' + String(entry.card.accessibilityId || '?')); return; }
      restricts = restricts.concat(narrowed);
      var prefix = 'rv_hub_' + index + '_';
      var keys = {};

      if (shape.kind === 'split') {
        // A line for each kind of content, with its total written beside the
        // name it shares with the line.
        var lines = shape.chart.series.map(hubSeriesPoints);
        var legend = hubFind(entry.card.bodyContent, 'simpleMetricViewModel', true);
        var figures = [];
        var whole = !narrowed.length && lines.length <= HUB_CONTENT_TYPES.length && lines.every(function (line, at) {
          if (!line || line.length !== lines[0].length) return false;
          for (var i = 0; i < line.length; i++) if (line[i].domain !== lines[0][i].domain) return false;
          var label = shape.chart.series[at].label;
          var found = legend.filter(function (metric) {
            return typeof label === 'string' && metric.subtitle && metric.subtitle.content === label && metric.value && typeof metric.value.content === 'string';
          });
          if (found.length !== 1) return false;
          figures.push(found[0]);
          return true;
        });
        var days = whole ? hubDailyRange(lines[0]) : null;
        if (!days) { log('insights: left raw, a chart by kind of content drawn in a way this does not know: ' + String(entry.card.accessibilityId || '?')); return; }
        HUB_CONTENT_TYPES.forEach(function (type) {
          var only = restricts.concat([{ dimension: { type: 'CREATOR_CONTENT_TYPE' }, inValues: [type] }]);
          keys['engaged_' + type] = query(prefix + type + '_engaged', { dimensions: [{ type: 'DAY' }], range: days.range, restricts: only, currency: ctx.currency });
          keys['raw_' + type] = query(prefix + type + '_raw', { dimensions: [{ type: 'DAY' }], range: days.range, restricts: only, currency: ctx.currency, metric: SOURCE_METRIC });
        });
        if (entry.params.time_period) periodRanges[hubEntityKey(entry.entity) + '|' + entry.params.time_period] = days.range;
        plans.push({ kind: 'split', entry: entry, chart: shape.chart, lines: lines, figures: figures, dateIds: days.dateIds, keys: keys });
        return;
      }

      var points = hubPoints(shape.chart);
      if (!points) return;
      // A chart card is rebuilt whole or not at all. Where the figure above
      // the chart is written in a way this does not know, redrawing the line
      // and renaming the card would leave a raw figure captioned as engaged.
      if (!hubHeadlineMetric(entry.card)) {
        log('insights: left raw, a chart whose figure this cannot find: ' + String(entry.card.accessibilityId || '?'));
        return;
      }

      if (shape.kind === 'realtime') {
        var step = points.length > 1 ? points[1].domain - points[0].domain : HOUR_MS;
        // Only an hourly chart on whole hours can be asked for by the hour.
        if (step !== HOUR_MS || points[0].domain % HOUR_MS !== 0) return;
        var hours = { kind: 'hours', startMs: points[0].domain, endMs: points[points.length - 1].domain + step };
        keys.hours = query(prefix + 'hours', { dimensions: [{ type: 'HOUR' }], range: hours, restricts: restricts, currency: ctx.currency });
        if (!realtimeWindow) realtimeWindow = hours;
        plans.push({ kind: 'realtime', entry: entry, chart: shape.chart, points: points, keys: keys });
        return;
      }

      // A video's chart "since published" plots a running total, a point a
      // day from the moment it went up and a last one at this moment.
      if (entry.params.time_period === 'since_publish') {
        var offsetSecs = hubZoneOffsetSecs(now);
        var todayStart = startOfToday(offsetSecs);
        var liveEnd = Math.ceil(now / HOUR_MS) * HOUR_MS;
        var startMs = points[0].domain;
        if (now - startMs <= HOURLY_WINDOW_LIMIT_MS) {
          var liveStart = Math.min(Math.floor(startMs / HOUR_MS) * HOUR_MS, todayStart);
          keys.hours = query(prefix + 'hours', { dimensions: [{ type: 'HOUR' }], range: { kind: 'hours', startMs: liveStart, endMs: liveEnd }, restricts: restricts, currency: ctx.currency });
        } else {
          keys.days = query(prefix + 'days', { dimensions: [{ type: 'DAY' }], range: dayRange(startMs, todayStart, offsetSecs), restricts: restricts, currency: ctx.currency });
          if (liveEnd > todayStart) {
            keys.hours = query(prefix + 'hours', { dimensions: [{ type: 'HOUR' }], range: { kind: 'hours', startMs: todayStart, endMs: liveEnd }, restricts: restricts, currency: ctx.currency });
          }
        }
        plans.push({ kind: 'cumulative', entry: entry, chart: shape.chart, points: points, keys: keys, offsetSecs: offsetSecs });
        return;
      }

      // Any other period is a point per day, each on its own midnight.
      var daily = hubDailyRange(points);
      if (!daily) { log('insights: left raw, a chart that is not drawn a day at a time: ' + String(entry.card.accessibilityId || '?')); return; }
      var dateIds = daily.dateIds;
      var first = points[0].domain;
      var range = daily.range;
      keys.series = query(prefix + 'series', { dimensions: [{ type: 'DAY' }], range: range, restricts: restricts, currency: ctx.currency });

      // The mark beside the figure judges it against what is usual, and was
      // made from raw views, so it is only redone where Studio drew one.
      var headline = hubHeadlineMetric(entry.card);
      var zone = { restricts: restricts, currency: ctx.currency, offsetSecs: hubDayOffsetSecs(first) };
      if (headline && headline.icon) {
        var typicalNode = typicalHistoryNode(prefix + 'typical', zone, range);
        if (typicalNode) { nodes.push(typicalNode); keys.typical = typicalNode.key; }
      }
      if (entry.params.time_period) periodRanges[hubEntityKey(entry.entity) + '|' + entry.params.time_period] = range;
      plans.push({ kind: 'daily', entry: entry, chart: shape.chart, points: points, dateIds: dateIds, range: range, keys: keys, zone: zone });
    });

    described.forEach(function (entry, index) {
      var shape = entry.shape;
      if (!shape || shape.chart) return;
      var entity = entry.entity || pageEntity || (currentChannelId() ? { channelId: currentChannelId() } : null);
      var restricts = entity ? entityRestricts(entity) : null;
      var narrowed = hubFilterRestricts(entry.params);
      var list = hubListRows(entry.card);
      if (!restricts || !narrowed || !list || !list.rows.length) return;
      restricts = restricts.concat(narrowed);
      var prefix = 'rv_hub_' + index + '_';

      if (shape.kind === 'snapshot') {
        // The newest video, named in the first row, with a row per metric
        // beneath it. Views are the first of those, and the only one that is a
        // count rather than a rate or a length of time.
        var videoId = hubItemVideoId(list.rows[0].item);
        var row = list.rows[1] && list.rows[1].item;
        var label = row && row.trailingLabel;
        if (!videoId || !label || typeof label.content !== 'string' || !/\d/.test(label.content) || /[%:]/.test(label.content)) return;
        // The card counts from the moment the video was published, which is
        // not in the card, so its query is written once that has been looked
        // up. A video can have been watched before it was published, and its
        // whole life would count those views too.
        var snapshotPlan = {
          kind: 'snapshot', entry: entry, row: row, videoId: videoId, key: prefix + 'video',
          channelId: entity.channelId || currentChannelId(),
          restricts: restricts.concat([{ dimension: { type: 'VIDEO' }, inValues: [videoId] }])
        };
        plans.push(snapshotPlan);
        dated.push(snapshotPlan);
        return;
      }

      var rows = [];
      list.rows.forEach(function (each) {
        var id = hubItemVideoId(each.item);
        if (id && each.item.trailingLabel && typeof each.item.trailingLabel.content === 'string') rows.push({ slot: each.slot, item: each.item, videoId: id });
      });
      // A list with a row this cannot name would end up half converted.
      if (!rows.length || rows.length !== list.rows.length) return;

      var range = null;
      if (shape.kind === 'realtimeList') {
        var end = Math.ceil(now / HOUR_MS) * HOUR_MS;
        range = realtimeWindow || { kind: 'hours', startMs: end - HUB_REALTIME_HOURS * HOUR_MS, endMs: end };
      } else {
        var period = entry.params.time_period;
        range = periodRanges[hubEntityKey(entity) + '|' + period] || null;
        if (!range && HUB_PERIOD_DAYS[period]) {
          var zoneSecs = hubZoneOffsetSecs(now);
          var today = startOfToday(zoneSecs);
          range = dayRange(today - HUB_PERIOD_DAYS[period] * DAY_MS, today, zoneSecs);
        }
      }
      if (!range) { log('insights: left raw, a list over a period this cannot date:', entry.params && entry.params.time_period); return; }

      var ids = rows.map(function (each) { return each.videoId; });
      var listKey = query(prefix + 'videos', {
        dimensions: [{ type: 'VIDEO' }],
        range: range,
        restricts: restricts.concat([{ dimension: { type: 'VIDEO' }, inValues: ids }]),
        currency: ctx.currency,
        limit: Math.max(ids.length, 25)
      });
      plans.push({ kind: 'list', entry: entry, holder: list.holder, rows: rows, key: listKey });
    });

    return { nodes: nodes, plans: plans, cards: cards, dated: dated };
  }

  // The latest-video card's views, over the video's life since it was
  // published: the video list dates it, exactly as it does for the ranking,
  // and the figure is asked for from that hour to this one.
  function hubSnapshotQueries(plan, ctx) {
    return Promise.all(plan.dated.map(function (item) {
      if (!item.channelId) return null;
      var lookup = { context: ctx.context, headers: ctx.headers, channelId: item.channelId };
      return fetchPublishTimes(lookup, [item.videoId]).then(function (times) {
        var published = times && times[item.videoId];
        if (!published) { log('insights: latest video left raw, it could not be dated'); return null; }
        return {
          key: item.key,
          value: {
            query: buildQuery({
              dimensions: [{ type: 'VIDEO' }],
              range: { kind: 'hours', startMs: Math.floor(published / HOUR_MS) * HOUR_MS, endMs: Math.ceil(Date.now() / HOUR_MS) * HOUR_MS },
              restricts: item.restricts,
              currency: ctx.currency,
              limit: 1
            })
          }
        };
      });
    })).then(function (nodes) {
      nodes = nodes.filter(Boolean);
      return nodes.length ? runQueries(ctx, nodes) : {};
    }).catch(function (error) {
      log('insights: latest video left raw', error);
      return {};
    });
  }

  function hubRewordCaptions(card, label) {
    if (typeof label !== 'string' || !label) return;
    hubFind(card.bodyContent, 'basicContentViewModel', true).forEach(function (content) {
      if (!Array.isArray(content.paragraphs)) return;
      content.paragraphs.forEach(function (paragraph) {
        if (!paragraph || typeof paragraph !== 'object') return;
        Object.keys(paragraph).forEach(function (key) {
          var holder = paragraph[key];
          if (holder && typeof holder === 'object' && holder.content === label) hubReword(holder);
        });
      });
    });
  }

  // Writes a chart by kind of content again: each line from the engaged days
  // of its own kind, the total beside each name, and the figures a point
  // shows on hover, which are listed under the same names.
  function hubApplySplit(item, results, locale) {
    var chart = item.chart;
    function days(key) {
      var table = results[key];
      var byDate = {};
      if (table.labels) for (var i = 0; i < table.labels.length; i++) byDate[String(table.labels[i])] = Number(table.values[i]);
      return item.dateIds.map(function (id) { return Object.prototype.hasOwnProperty.call(byDate, id) ? byDate[id] : 0; });
    }
    var rawByType = {};
    HUB_CONTENT_TYPES.forEach(function (type) { rawByType[type] = days(item.keys['raw_' + type]); });
    var drawn = item.lines.map(function (line) { return line.map(function (point) { return point.measure || 0; }); });
    var kinds = hubMatchSeries(drawn, rawByType);
    if (!kinds) return false;

    var tallest = 0;
    var byLabel = {};
    item.lines.forEach(function (line, at) {
      var values = days(item.keys['engaged_' + kinds[at]]);
      var byDomain = {};
      var total = 0;
      line.forEach(function (point, index) {
        hubSetMeasure(point, values[index]);
        byDomain[point.domain] = values[index];
        total += values[index];
        if (values[index] > tallest) tallest = values[index];
      });
      byLabel[chart.series[at].label] = byDomain;
      var figure = item.figures[at].value;
      hubSetText(figure, hubFormat(total, hubStyle(figure.content), locale));
    });

    hubRescaleAxis(chart.primaryMeasureAxis, tallest, locale);
    if (Array.isArray(chart.dataHovercards)) {
      chart.dataHovercards.forEach(function (entry) {
        if (!entry) return;
        hubFind(entry.hovercard, 'listItemViewModel').forEach(function (row) {
          var name = row.title && row.title.content;
          var holder = row.trailingLabel;
          if (typeof name !== 'string' || !Object.prototype.hasOwnProperty.call(byLabel, name)) return;
          var value = byLabel[name][entry.domainValue];
          if (value === undefined || !holder || typeof holder.content !== 'string') return;
          var before = holder.content;
          var after = hubFormat(value, hubStyle(before), locale);
          hubSetText(holder, after);
          if (typeof entry.accessibilityLabel === 'string') entry.accessibilityLabel = entry.accessibilityLabel.split(name + ': ' + before).join(name + ': ' + after);
        });
        if (typeof entry.accessibilityLabel === 'string') entry.accessibilityLabel = hubRewordText(entry.accessibilityLabel);
      });
    }

    delete chart.rangeSeries;
    var header = hubHeader(item.entry.card);
    if (header) hubReword(header.headline);
    if (typeof chart.accessibilityLabel === 'string') chart.accessibilityLabel = hubRewordText(chart.accessibilityLabel);
    return true;
  }

  // Writes one chart card again from a list of values, one per point.
  function hubApplyChart(item, values, figure, locale) {
    var card = item.entry.card;
    var chart = item.chart;
    var byDomain = {};
    item.points.forEach(function (point, index) {
      hubSetMeasure(point, values[index]);
      byDomain[point.domain] = values[index];
    });

    var headline = hubHeadlineMetric(card);
    if (headline) hubSetText(headline.value, hubFormat(figure, hubStyle(headline.value.content), locale));

    var tallest = 0;
    values.forEach(function (value) { if (value > tallest) tallest = value; });
    hubRescaleAxis(chart.primaryMeasureAxis, tallest, locale);
    hubRewriteHovercards(chart, function (domain) { return byDomain[domain]; }, locale);

    // A band of what is typical, drawn behind the line from raw views.
    delete chart.rangeSeries;

    var header = hubHeader(card);
    if (header) hubReword(header.headline);
    // A small tile has no header and is named in its body instead, in the
    // same word its line is.
    if (chart.series[0]) hubRewordCaptions(card, chart.series[0].label);
    if (chart.series[0] && typeof chart.series[0].label === 'string') chart.series[0].label = hubRewordText(chart.series[0].label);
    if (typeof chart.accessibilityLabel === 'string') chart.accessibilityLabel = hubRewordText(chart.accessibilityLabel);
    return headline;
  }

  // The mark beside the figure, redone from the channel's own engaged history
  // exactly as the typical range is on the other screens. Whatever else the
  // server attached to the figure described raw views, so it goes.
  function hubApplyComparison(headline, figure, typical, locale) {
    if (!headline) return;
    var tooltip = headline.iconTooltip && headline.iconTooltip.tooltipViewModel && headline.iconTooltip.tooltipViewModel.tooltipText;
    Object.keys(headline).forEach(function (key) {
      if (key !== 'value' && key !== 'valueSize') delete headline[key];
    });
    if (!typical) return;

    var lower = typical.typicalRange.lowerBound;
    var upper = typical.typicalRange.upperBound;
    var verdict = figure > upper ? 'up' : figure < lower ? 'down' : 'typical';
    headline.icon = { sources: [{ customImageSource: { youtubeIconSource: { clientResource: { icon: HUB_ICONS[verdict] } } } }] };
    headline.iconColorToken = {
      ytSysColorBaselineReference: verdict === 'down' ? 'YT_SYS_COLOR_BASELINE_REFERENCE_TEXT_SECONDARY' : 'YT_SYS_COLOR_BASELINE_REFERENCE_THEMED_GREEN'
    };
    // The sentence is only written again in the one wording it is known in.
    if (verdict === 'typical' && typeof tooltip === 'string' && /^About the same as the usual /.test(tooltip)) {
      headline.iconTooltip = {
        tooltipViewModel: { tooltipText: 'About the same as the usual ' + hubFormat(lower, 'compact', locale) + ' – ' + hubFormat(upper, 'compact', locale) }
      };
    }
  }

  function applyHub(plan, results, ctx) {
    var locale = hubLocale(ctx);
    var changed = false;
    var done = [];
    var left = [];

    plan.plans.forEach(function (item) {
      var name = String(item.entry.card.accessibilityId || item.kind);
      function answeredAll(keys) {
        return Object.keys(keys).every(function (part) { return part === 'typical' || !!results[keys[part]]; });
      }

      if (item.kind === 'daily') {
        var series = results[item.keys.series];
        if (!series) { left.push(name); return; }
        var byDate = {};
        if (series.labels) for (var s = 0; s < series.labels.length; s++) byDate[String(series.labels[s])] = Number(series.values[s]);
        var daily = item.dateIds.map(function (id) { return Object.prototype.hasOwnProperty.call(byDate, id) ? byDate[id] : 0; });
        var total = daily.reduce(function (a, b) { return a + b; }, 0);
        var headline = hubApplyChart(item, daily, total, locale);
        var history = item.keys.typical ? results[item.keys.typical] : null;
        hubApplyComparison(headline, total, history ? typicalFromHistory(history, item.zone, item.range) : null, locale);
        done.push(name);
        changed = true;
        return;
      }

      if (item.kind === 'split') {
        if (!answeredAll(item.keys)) { left.push(name); return; }
        if (!hubApplySplit(item, results, locale)) {
          log('insights: left raw, the lines of a chart by kind of content could not be told apart: ' + name);
          left.push(name);
          return;
        }
        done.push(name);
        changed = true;
        return;
      }

      if (item.kind === 'realtime') {
        var hourly = results[item.keys.hours];
        if (!hourly) { left.push(name); return; }
        var byHour = {};
        if (hourly.labels) for (var h = 0; h < hourly.labels.length; h++) byHour[String(Number(hourly.labels[h]))] = Number(hourly.values[h]);
        var bars = item.points.map(function (point) { return Object.prototype.hasOwnProperty.call(byHour, point.domain) ? byHour[point.domain] : 0; });
        hubApplyChart(item, bars, bars.reduce(function (a, b) { return a + b; }, 0), locale);
        done.push(name);
        changed = true;
        return;
      }

      if (item.kind === 'cumulative') {
        if (!answeredAll(item.keys)) { left.push(name); return; }
        // The same buckets and the same running total as a since-published
        // chart on the other screens, so the two pages agree.
        var buckets = collectBuckets({ keys: item.keys, cumulative: true }, results, { offsetSecs: item.offsetSecs });
        var sum = buckets.reduce(function (a, bucket) { return a + bucket.value; }, 0);
        var datums = item.points.map(function (point) { return { x: point.domain, y: 0 }; });
        fillSeries(datums, buckets, true);
        if (datums.length) datums[datums.length - 1].y = sum;
        hubApplyComparison(hubApplyChart(item, datums.map(function (datum) { return Math.round(datum.y); }), sum, locale), sum, null, locale);
        done.push(name);
        changed = true;
        return;
      }

      if (item.kind === 'snapshot') {
        var lifetime = results[item.key];
        if (!lifetime) { left.push(name); return; }
        var views = 0;
        if (lifetime.labels) for (var v = 0; v < lifetime.labels.length; v++) if (String(lifetime.labels[v]) === item.videoId) views = Number(lifetime.values[v]);
        var label = item.row.trailingLabel;
        hubSetText(label, hubFormat(views, hubStyle(label.content), locale));
        hubReword(item.row.title);
        done.push(name);
        changed = true;
        return;
      }

      if (item.kind === 'list') {
        var answer = results[item.key];
        if (!answer) { left.push(name); return; }
        var byVideo = {};
        if (answer.labels) for (var a = 0; a < answer.labels.length; a++) byVideo[String(answer.labels[a])] = Number(answer.values[a]);
        item.rows.forEach(function (row) {
          row.value = Object.prototype.hasOwnProperty.call(byVideo, row.videoId) ? byVideo[row.videoId] : 0;
          var trailing = row.item.trailingLabel;
          hubSetText(trailing, hubFormat(row.value, hubStyle(trailing.content), locale));
        });

        // The list is a ranking, so it is put in the order the engaged
        // figures give. Whether a row has a rule beneath it belongs to its
        // place in the list rather than to the video, so that stays put.
        var slots = item.rows.map(function (row) { return row.slot; });
        var rules = item.rows.map(function (row) { return row.item.hasDividerBelow; });
        var ordered = item.rows.map(function (row, index) { return { row: row, index: index }; });
        ordered.sort(function (x, y) { return y.row.value - x.row.value || x.index - y.index; });
        ordered.forEach(function (each, position) {
          var model = each.row.item;
          if (rules[position] === undefined) delete model.hasDividerBelow;
          else model.hasDividerBelow = rules[position];
          item.holder[slots[position]] = { listItemViewModel: model };
        });

        var header = hubHeader(item.entry.card);
        if (header) hubReword(header.sublabel);
        done.push(name);
        changed = true;
      }
    });

    log('insights converted', { cards: done, left: left });
    return changed;
  }

  function convertHub(payload, ctx) {
    var plan = planHub(payload, ctx);
    if (debugEnabled()) {
      log('insights cards: ' + plan.cards.map(function (card) { return String(card.accessibilityId || '?'); }).join(', '));
    }
    if (!plan.nodes.length && !plan.dated.length) return Promise.resolve(false);
    var asked = plan.nodes.length ? runQueries(ctx, plan.nodes) : Promise.resolve({});
    return Promise.all([asked, hubSnapshotQueries(plan, ctx)]).then(function (both) {
      var results = both[0];
      Object.keys(both[1]).forEach(function (key) { results[key] = both[1][key]; });
      return applyHub(plan, results, ctx);
    });
  }

  /* -------------------------------------------------------- reading fetch */

  var nativeFetch = typeof window.fetch === 'function' ? window.fetch : null;

  function fetchUrl(input) {
    if (typeof input === 'string') return input;
    if (input && typeof input.url === 'string') return input.url;
    return input === undefined || input === null ? '' : String(input);
  }

  // A request body arrives as text, as bytes or as a blob, and Studio sends
  // its own compressed.
  function fetchBodyText(body, encoding) {
    if (typeof body === 'string') return Promise.resolve(body);
    if (typeof Blob === 'function' && body instanceof Blob) {
      return body.arrayBuffer().then(function (buffer) { return fetchBodyText(buffer, encoding); });
    }
    if (!(body instanceof ArrayBuffer) && !ArrayBuffer.isView(body)) return Promise.resolve(null);
    if (/gzip/i.test(encoding || '')) {
      if (typeof DecompressionStream !== 'function' || typeof Response !== 'function' || typeof Blob !== 'function') return Promise.resolve(null);
      return new Response(new Blob([body]).stream().pipeThrough(new DecompressionStream('gzip'))).text();
    }
    if (typeof TextDecoder !== 'function') return Promise.resolve(null);
    return Promise.resolve(new TextDecoder().decode(body));
  }

  function pageContext() {
    try {
      if (window.ytcfg && typeof window.ytcfg.get === 'function') return window.ytcfg.get('INNERTUBE_CONTEXT') || null;
    } catch (e) { /* not available on this page */ }
    return null;
  }

  // What a query of this extension's own needs from the request it rides
  // behind: the headers that sign it in, and the context naming the channel
  // being worked on. Both are read from a copy taken before the request goes
  // out, since sending it uses the body up.
  function fetchRequestInfo(input, init) {
    var headers = {};
    function take(source) {
      if (!source) return;
      if (Array.isArray(source)) source.forEach(function (pair) { headers[String(pair[0]).toLowerCase()] = pair[1]; });
      else if (typeof source.forEach === 'function') source.forEach(function (value, name) { headers[String(name).toLowerCase()] = value; });
      else Object.keys(source).forEach(function (name) { headers[name.toLowerCase()] = source[name]; });
    }

    var isRequest = !!input && typeof input === 'object' && typeof input.clone === 'function';
    if (isRequest) take(input.headers);
    if (init) take(init.headers);

    var encoding = headers['content-encoding'] || '';
    var body;
    try {
      if (init && init.body !== undefined && init.body !== null) body = fetchBodyText(init.body, encoding);
      else if (isRequest) body = input.clone().arrayBuffer().then(function (buffer) { return fetchBodyText(buffer, encoding); });
      else body = Promise.resolve(null);
    } catch (e) { body = Promise.resolve(null); }

    // The extension's query has a body of its own, sent as plain JSON.
    delete headers['content-encoding'];
    delete headers['content-length'];
    headers['content-type'] = 'application/json';

    var context = body.then(function (text) {
      if (!text) return null;
      var parsed = JSON.parse(text);
      return parsed && parsed.context ? parsed.context : null;
    }).catch(function () { return null; }).then(function (found) { return found || pageContext(); });

    return { headers: headers, context: context };
  }

  // A response can only be read once, so the page is handed a new one carrying
  // the rewritten body and everything else the original said about itself.
  function rebuildResponse(response, text) {
    var headers = new Headers(response.headers);
    headers.delete('content-length');
    headers.delete('content-encoding');
    var rebuilt = new Response(text, { status: response.status, statusText: response.statusText, headers: headers });
    ['url', 'redirected', 'type'].forEach(function (name) {
      try { Object.defineProperty(rebuilt, name, { configurable: true, value: response[name] }); } catch (e) { /* keeps its own */ }
    });
    return rebuilt;
  }

  // Resolves with the response the page should read: rewritten if the cards in
  // it were converted, and the one Studio sent in every other case - a body
  // that is not an Insights page, a query that failed, an error in here, or a
  // conversion still running when the deadline passes.
  function convertFetched(response, info) {
    if (!response || !response.ok || typeof response.clone !== 'function') return Promise.resolve(response);
    if (typeof Response !== 'function' || typeof Headers !== 'function') return Promise.resolve(response);

    var copy;
    try { copy = response.clone(); } catch (e) { return Promise.resolve(response); }

    return new Promise(function (resolve) {
      var settled = false;
      function finish(value) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      }
      var timer = setTimeout(function () {
        log('insights: still converting at the deadline, page served as Studio sent it');
        finish(response);
      }, HUB_DEADLINE_MS);

      copy.text().then(function (text) {
        if (text.indexOf(HUB_MARKER) === -1) return response;
        var payload = JSON.parse(text);
        return info.context.then(function (context) {
          if (!context) { log('insights: left raw, the request carried no context to ask with'); return response; }
          var ctx = { context: context, headers: info.headers, currency: 'USD', offsetSecs: 0 };
          return convertHub(payload, ctx).then(function (changed) {
            return changed ? rebuildResponse(response, JSON.stringify(payload)) : response;
          });
        });
      }).then(finish, function (error) {
        fault('insights conversion failed: ' + error);
        finish(response);
      });
    });
  }

  if (nativeFetch) {
    window.fetch = function (input, init) {
      // Fail open, exactly as the request patch does: anything unexpected in
      // here ends with Studio's own request and Studio's own response.
      var info = null;
      try {
        if (enabled() && !skipped('insights') && fetchUrl(input).indexOf(BROWSE_PATH) !== -1) info = fetchRequestInfo(input, init);
      } catch (error) {
        log('could not read a fetch request, leaving it alone', error);
        info = null;
      }

      var pending = nativeFetch.apply(this, arguments);
      if (!info) return pending;
      return pending.then(function (response) {
        try { return convertFetched(response, info); }
        catch (error) { fault('insights conversion threw: ' + error); return response; }
      });
    };
  }

  /* -------------------------------------------------------------- patches */

  XMLHttpRequest.prototype.open = function (method, url) {
    this.__realViewMethod = method;
    this.__realViewUrl = String(url);
    this.__realViewHeaders = {};
    this.__realViewDelivered = false;
    return nativeOpen.apply(this, arguments);
  };

  XMLHttpRequest.prototype.setRequestHeader = function (name, value) {
    if (this.__realViewHeaders) this.__realViewHeaders[name] = value;
    return nativeSetRequestHeader.apply(this, arguments);
  };

  XMLHttpRequest.prototype.abort = function () {
    if (this.__realViewSource) { try { nativeAbort.call(this.__realViewSource); } catch (e) {} }
    return nativeAbort.apply(this, arguments);
  };

  XMLHttpRequest.prototype.send = function (body) {
    // Fail open. Anything unexpected in here must end with Studio's request
    // going out untouched rather than with an exception thrown into Studio's
    // own networking code, which would leave the screen waiting forever.
    try {
      return route(this, body, arguments);
    } catch (error) {
      log('routing failed, sending the request untouched', error);
      return nativeSend.apply(this, arguments);
    }
  };

  function route(xhr, body, args) {
    var url = xhr.__realViewUrl || '';

    if (!enabled() || typeof body !== 'string') return nativeSend.apply(xhr, args);

    // Standing down means the extension sends nothing of its own for the rest
    // of the page. Substituting a figure it already holds costs no request, so
    // those surfaces go on being converted from what is remembered - and where
    // nothing is remembered they leave the figures raw and say so. The two
    // techniques that work by asking the server a different question have
    // nothing to fall back on, so they stop.

    // The dashboard's own queries name their metric, so they only need the
    // metric swapped on the way out and restored on the way in. Queries this
    // extension issues carry their own label and are left alone.
    if (url.indexOf(DASHBOARD_PATH) !== -1 && !skipped('join') && !standingDown()) {
      if (body.indexOf('"' + SOURCE_METRIC + '"') === -1 || body.indexOf('"' + TARGET_METRIC + '"') !== -1) {
        return nativeSend.apply(xhr, args);
      }
      return proxy(xhr, body, swapRequestedMetric, dashboardConverter);
    }

    if (url.indexOf(JOIN_PATH) !== -1 && !skipped('join') && !standingDown()) {
      var ours = body.indexOf('"realview"') !== -1;
      var hasSource = body.indexOf('"' + SOURCE_METRIC + '"') !== -1;
      // A query that already asks for both metrics would end up with a
      // duplicate column, and renaming its answer back would be ambiguous.
      var mixed = body.indexOf('"' + TARGET_METRIC + '"') !== -1;
      if (ours || !hasSource || mixed) return nativeSend.apply(xhr, args);

      // The typical range is worked out here, alongside the request, so it is
      // usually ready by the time Studio reads the answer.
      var typical = { stats: null };
      var ctx = dashboardContext(xhr, body);
      if (ctx && ctx.range) {
        computeTypical(ctx, ctx.range).then(function (stats) { typical.stats = stats; }).catch(function () {});
      }

      var textDescriptor = Object.getOwnPropertyDescriptor(XMLHttpRequest.prototype, 'responseText');
      var responseDescriptor = Object.getOwnPropertyDescriptor(XMLHttpRequest.prototype, 'response');
      var cache = { from: null, to: null };

      function transform(raw) {
        if (typeof raw !== 'string' || raw === '') return raw;
        if (cache.from === raw) return cache.to;
        var out = restoreMetric(raw);
        if (typical.stats) {
          try {
            var payload = JSON.parse(out);
            if (applyTypical(payload, typical.stats)) out = JSON.stringify(payload);
          } catch (e) { /* leave the renamed text as it is */ }
        }
        cache.from = raw;
        cache.to = out;
        return out;
      }

      Object.defineProperty(xhr, 'responseText', {
        configurable: true,
        get: function () { return transform(textDescriptor.get.call(xhr)); }
      });
      Object.defineProperty(xhr, 'response', {
        configurable: true,
        get: function () { return transform(responseDescriptor.get.call(xhr)); }
      });
      markConverted('dashboard');
      log('dashboard query converted');
      return nativeSend.call(xhr, swapRequestedMetric(body));
    }

    // The card request names the metrics its cards should use, so asking for
    // the engaged one is enough; only its realtime card needs substituting.
    if (url.indexOf(CARDS_PATH) !== -1 && !skipped('cards')) return proxy(xhr, body, null, cardsConverter);

    if (url.indexOf(SCREEN_PATH) !== -1 && !skipped('screen')) return proxy(xhr, body, null, analyticsConverter);

    if (isVideoListUrl(url) && !skipped('videos')) return proxy(xhr, body, null, videoListConverter);

    logUnhandled(url);
    return nativeSend.apply(xhr, args);
  }

  /* ---------------------------------------------------------- diagnostics */

  // A Studio update can move a screen to an address this extension does not
  // know, or to fetch, which it does not read. Either way the figures stay raw
  // with nothing to say why, so with the debug switch on each such address is
  // named once in the console.
  var STUDIO_API_PATHS = ['/youtubei/v1/yta_web/', '/youtubei/v1/creator/'];
  var unhandledSeen = {};
  var fetchSeen = {};

  function studioApiPath(url) {
    var text = String(url || '');
    var matched = STUDIO_API_PATHS.some(function (path) { return text.indexOf(path) !== -1; });
    if (!matched) return null;
    var path = text.split('?')[0].split('#')[0];
    var scheme = path.indexOf('://');
    if (scheme !== -1) {
      var slash = path.indexOf('/', scheme + 3);
      path = slash === -1 ? '/' : path.slice(slash);
    }
    return path;
  }

  function logUnhandled(url) {
    if (!debugEnabled()) return;
    var path = studioApiPath(url);
    if (!path || unhandledSeen[path]) return;
    unhandledSeen[path] = true;
    log('not handled: ' + path);
  }

  // Only watched here. fetch is read for one address alone, the Insights
  // overview's, and a request to any other goes out as Studio wrote it.
  if (typeof PerformanceObserver === 'function') {
    try {
      new PerformanceObserver(function (list) {
        if (!debugEnabled()) return;
        list.getEntries().forEach(function (entry) {
          if (entry.initiatorType !== 'fetch') return;
          var path = studioApiPath(entry.name);
          if (!path || fetchSeen[path]) return;
          fetchSeen[path] = true;
          log('requested with fetch, which RealView does not read: ' + path);
        });
      }).observe({ type: 'resource', buffered: true });
    } catch (e) { /* an observer is a convenience; without one nothing is lost */ }
  }

})();
