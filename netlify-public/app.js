(function () {
  'use strict';

  // This frontend is also published unchanged to GitHub Pages (a different
  // origin than the Netlify site), so it normally needs an absolute URL to
  // reach the one deployed function rather than a path on its own origin.
  // Locally, under `netlify dev`, the function is served from this same
  // origin (no deploy, no CORS, and - with .env pointed at the local
  // national.db - no Turso traffic either), so stay relative there.
  var API_BASE = /^(localhost|127\.0\.0\.1)$/.test(window.location.hostname)
    ? '/.netlify/functions/query'
    : 'https://nrcan-step-code-dashboard.netlify.app/.netlify/functions/query';
  var MIN_YEAR = 2016;
  var MAX_YEAR = 2026;
  var PARTIAL_YEAR_LABELS = { 2026: 'H1 2026' };
  function yearLabel(y) { return PARTIAL_YEAR_LABELS[y] || String(y); }

  var SERIES_COLORS = ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23', '#9887ef', '#eb6263'];
  // Matches the BC-only dashboard's own FUEL_SPLIT_COLORS, for the two
  // Emissions-tab charts split into all-electric vs. has-gas homes.
  var FUEL_SPLIT_COLORS = { electric: '#2f7d6b', gas: '#c76b4a' };

  // Steps 3-5's ACH50 airtightness targets (BC Energy Step Code, Part 9).
  // Steps 1-2 have no line drawn (Step 1 has no airtightness target; the
  // Step 2 figure couldn't be confirmed against the official BC Building
  // Code table, so it was dropped rather than shown unverified). Shown here
  // too (not just on the BC-only dashboard) since step_achieved/el_achieved
  // are computed nationwide as a comparative "what if under the BC Energy
  // Step Code" metric - see add_stepcode_columns.py.
  var SQFT_PER_SQM = 10.7639;
  var BTUH_PER_WATT = 3.412142;

  var ACH_STEP_THRESHOLDS = [
    { value: 2.5, label: 'Step 3' },
    { value: 1.5, label: 'Step 4' },
    { value: 1.0, label: 'Step 5' }
  ];
  // NLA/NLR step targets, sourced from the workbook's own "NLA Step
  // Achieved" / "NLR Step Achieved" formulas (see method.html on the BC
  // dashboard).
  var NLA_STEP_THRESHOLDS = [
    { value: 1.2, label: 'Step 3' },
    { value: 0.72, label: 'Step 4' },
    { value: 0.48, label: 'Step 5' }
  ];
  var NLR_STEP_THRESHOLDS = [
    { value: 0.89, label: 'Step 3' },
    { value: 0.53, label: 'Step 4' },
    { value: 0.35, label: 'Step 5' }
  ];

  var PROVINCES = [
    ['', 'All of Canada'], ['BC', 'British Columbia'], ['AB', 'Alberta'], ['SK', 'Saskatchewan'],
    ['MB', 'Manitoba'], ['ON', 'Ontario'], ['QC', 'Quebec'], ['NB', 'New Brunswick'],
    ['NS', 'Nova Scotia'], ['PE', 'Prince Edward Island'], ['NL', 'Newfoundland and Labrador'],
    ['YT', 'Yukon'], ['NT', 'Northwest Territories'], ['NU', 'Nunavut']
  ];
  var PROVINCE_NAME = {}; PROVINCES.forEach(function (p) { if (p[0]) PROVINCE_NAME[p[0]] = p[1]; });

  // Must match DEFAULT_EMISSIONS_FACTORS in netlify/functions/query.mts and
  // the literal constants in add_stepcode_columns.py's ghgs_stepcode/calculated_ghgi
  // calculation - the BC Building Code values the dashboard's combustion-
  // fuel GHG figures are computed with by default. Electricity has no single
  // default shown here: it defaults to each home's own province's grid
  // intensity, computed server-side (elec_ef_default_gj in national.db) -
  // nothing to mirror on the client for that one.
  var DEFAULT_EF = { gas: 50, propane: 59.87, oil: 72.13 };

  var state = {
    province: 'BC', evalType: '', buildingType: '', climateZone: '', murb: '', stepAchieved: '',
    // 'year_built' (YEARBUILT's year - when the home was constructed) is the
    // default basis for every "by year" chart/filter, incl. "Entries by
    // year" (which should count homes by construction vintage, not by when
    // NRCan happened to evaluate/publish them). Both year_built and
    // year_entry (ENTRYDATE's year) are ~100% populated once YEARBUILT's own
    // normalization bug is fixed (see YEARBUILT_MIN_PLAUSIBLE_YEAR in
    // extract_data.py) - the earlier ~39%-coverage figure for year_built was
    // itself a symptom of that bug, not a real data gap. Replaces
    // source_year (which raw yearly CSV a row came from, not a property of
    // the home) in this role entirely.
    yearBasis: 'year_built',
    yearFrom: MIN_YEAR, yearTo: MAX_YEAR,
    // stat/collapseYears only affect the "by year" AVG and category-breakdown
    // charts (fetchAvgByYear/fetchCategoryByYear/fetchProvinceComparison) -
    // the discovery-style counts used elsewhere (e.g. drawStackedBars100's
    // % breakdowns) are unaffected by stat, since there's no "median count".
    stat: 'mean', collapseYears: false,
    ef: { elec: null, gas: null, propane: null, oil: null } // null = use the default for that fuel
  };

  function customFactorsActive() {
    return state.ef.elec != null || state.ef.gas != null || state.ef.propane != null || state.ef.oil != null;
  }
  // Only the overridden fields are included - the backend fills in whatever
  // isn't present (each fuel's BCBC default, or electricity's per-province
  // default) itself. All GHG math happens server-side/in SQL (ghgs_effective/
  // ghgi_effective for mode=rows, ghgs_custom/ghgi_custom for mode=aggregate)
  // so a value shown here always matches what an eventual data export would
  // produce under the same filters and factors - nothing is recomputed here.
  function efParams() {
    var p = {};
    if (state.ef.elec != null) p.ef_elec = state.ef.elec;
    if (state.ef.gas != null) p.ef_gas = state.ef.gas;
    if (state.ef.propane != null) p.ef_propane = state.ef.propane;
    if (state.ef.oil != null) p.ef_oil = state.ef.oil;
    return p;
  }
  // For aggregate (mode=aggregate) calls: when a GHG-based metric is in play
  // and any factor has been overridden, swap to the backend's custom-factor
  // metric name and pass the factors along as filter params; otherwise leave
  // the request untouched so it keeps hitting the precomputed, already-
  // verified ghg_kg/calculated_ghgi columns (and their cache).
  function applyCustomFactors(filters, metricKey) {
    if (!customFactorsActive() || (metricKey !== 'ghg_kg' && metricKey !== 'calculated_ghgi')) return filters;
    var out = Object.assign({}, filters, efParams());
    out.metric = metricKey === 'calculated_ghgi' ? 'ghgi_custom' : 'ghgs_custom';
    return out;
  }

  function currentFilters(opts) {
    opts = opts || {};
    var f = {};
    if (state.province && !opts.ignoreProvince) f.province = state.province;
    if (state.evalType) f.eval_type = state.evalType;
    if (state.buildingType) f.building_type = state.buildingType;
    if (state.climateZone) f.climate_zone = state.climateZone;
    if (state.murb === 'murb') f.is_murb = 1;
    else if (state.murb === 'non-murb') f.is_murb = 0;
    if (state.stepAchieved !== '') f.step_achieved = state.stepAchieved;
    f.year_basis = state.yearBasis;
    f.year_min = state.yearFrom;
    f.year_max = state.yearTo;
    return f;
  }

  function buildUrl(params) {
    var qs = Object.keys(params).filter(function (k) { return params[k] !== '' && params[k] != null; })
      .map(function (k) { return encodeURIComponent(k) + '=' + encodeURIComponent(params[k]); }).join('&');
    return API_BASE + (qs ? '?' + qs : '');
  }

  var cache = {};
  function apiGet(params) {
    var url = buildUrl(params);
    if (cache[url]) return cache[url];
    var p = fetch(url).then(function (r) { return r.json(); }).then(function (d) {
      if (d && d.error) throw new Error(d.error);
      return d;
    }).catch(function (err) {
      console.warn('API error for', url, err);
      return null;
    });
    cache[url] = p;
    return p;
  }
  function clearCache() { cache = {}; }

  // With "Collapse years" on, the by-year group_by is dropped entirely -
  // the backend then returns one ungrouped row (COUNT/AVG over every row
  // matching the still-active province/year-range/etc. filters) instead of
  // one row per year - wrapped here as a single pseudo-year ('all') so the
  // existing bar-chart drawing code doesn't need a separate code path.
  function fetchAvgByYear(metric, filters) {
    var params = Object.assign({ mode: 'aggregate', metric: metric }, filters);
    if (!state.collapseYears) params.group_by = state.yearBasis;
    if (state.stat === 'median') params.stat = 'median';
    return apiGet(params).then(function (rows) {
      if (!rows || !rows.length) return [];
      if (state.collapseYears) {
        var r = rows[0];
        return (r.n == null) ? [] : [{ year: 'all', avg: r.avg_value, n: r.n }];
      }
      return rows.map(function (r) { return { year: r.group_value, avg: r.avg_value, n: r.n }; })
        .filter(function (r) { return r.year != null; })
        .sort(function (a, b) { return a.year - b.year; });
    });
  }

  // Two independent fetchAvgByYear calls (has_gas=No / has_gas=Yes), merged
  // by year into one row per year with both groups' values - for the
  // Emissions tab's GHGs/GHG intensity charts, which must never pool
  // all-electric and has-gas homes into a single average (see
  // drawFuelSplitByYearBars). Respects collapseYears/stat exactly like a
  // plain fetchAvgByYear call, since each half is one.
  function fetchFuelSplitByYear(metric, filters) {
    var electricFilters = Object.assign({}, filters, { has_gas: 'No' });
    var gasFilters = Object.assign({}, filters, { has_gas: 'Yes' });
    return Promise.all([fetchAvgByYear(metric, electricFilters), fetchAvgByYear(metric, gasFilters)]).then(function (results) {
      var byYear = {};
      results[0].forEach(function (r) { byYear[r.year] = Object.assign(byYear[r.year] || { year: r.year }, { electric: r.avg, electricN: r.n }); });
      results[1].forEach(function (r) { byYear[r.year] = Object.assign(byYear[r.year] || { year: r.year }, { gas: r.avg, gasN: r.n }); });
      return Object.keys(byYear).map(function (k) { return byYear[k]; })
        .sort(function (a, b) { return a.year === 'all' ? -1 : b.year === 'all' ? 1 : a.year - b.year; });
    });
  }

  // Two-step pattern: discover the distinct category values present under the
  // current filters (one call, no year grouping), then issue one call per
  // category, grouped by year and filtered to that category, and assemble a
  // year x category count matrix client-side. Keeps every chart working
  // against the existing single-group_by aggregate endpoint - no backend
  // change needed for the *shape* of this query (only for which columns are
  // allowed to group by at all, which is a one-line allowlist addition).
  function fetchCategoryByYear(categoryCol, filters, opts) {
    opts = opts || {};
    var discoverParams = Object.assign({ mode: 'aggregate', group_by: categoryCol, metric: 'HEATEDFLOORAREA' }, filters);
    return apiGet(discoverParams).then(function (catRows) {
      if (!catRows || !catRows.length) return { years: [], catKeys: [], rows: [] };
      var cats = catRows.map(function (r) { return r.group_value; }).filter(function (c) { return c != null && c !== ''; });
      if (opts.catOrder) {
        cats = opts.catOrder.filter(function (c) { return cats.indexOf(c) !== -1; })
          .concat(cats.filter(function (c) { return opts.catOrder.indexOf(c) === -1; }));
      }
      // The discovery call above already pools every matching home across
      // the whole active year range (no group_by beyond the category
      // itself), so with "Collapse years" on it IS the collapsed result -
      // no need for the per-category by-year calls below at all.
      if (state.collapseYears) {
        var byCat = {};
        catRows.forEach(function (r) { if (r.group_value != null) byCat[r.group_value] = r.n; });
        var total = cats.reduce(function (a, c) { return a + (byCat[c] || 0); }, 0);
        var segs = cats.map(function (c) { return { category: c, count: byCat[c] || 0, pct: total ? 100 * (byCat[c] || 0) / total : 0 }; });
        return { years: ['all'], catKeys: cats, rows: [{ year: 'all', total: total, segs: segs }] };
      }
      var calls = cats.map(function (c) {
        var p = {}; p[categoryCol] = c;
        return apiGet(Object.assign({ mode: 'aggregate', group_by: state.yearBasis, metric: 'HEATEDFLOORAREA' }, filters, p))
          .then(function (rows) { return { cat: c, rows: rows || [] }; });
      });
      return Promise.all(calls).then(function (results) {
        var byYear = {};
        results.forEach(function (res) {
          res.rows.forEach(function (r) {
            if (r.group_value == null) return;
            var acc = byYear[r.group_value] || (byYear[r.group_value] = {});
            acc[res.cat] = r.n;
          });
        });
        var years = Object.keys(byYear).map(Number).sort(function (a, b) { return a - b; });
        var rowsOut = years.map(function (year) {
          var raw = byYear[year] || {};
          var total = cats.reduce(function (a, c) { return a + (raw[c] || 0); }, 0);
          var segs = cats.map(function (c) { return { category: c, count: raw[c] || 0, pct: total ? 100 * (raw[c] || 0) / total : 0 }; });
          return { year: year, total: total, segs: segs };
        });
        return { years: years, catKeys: cats, rows: rowsOut };
      });
    });
  }

  function fetchProvinceComparison(metric) {
    var filters = applyCustomFactors(currentFilters({ ignoreProvince: true }), metric);
    var params = Object.assign({ mode: 'aggregate', group_by: 'PROVINCE', metric: metric }, filters);
    if (state.stat === 'median') params.stat = 'median';
    return apiGet(params).then(function (rows) {
      if (!rows) return [];
      return rows.filter(function (r) { return r.group_value; })
        .map(function (r) { return { province: r.group_value, label: PROVINCE_NAME[r.group_value] || r.group_value, avg: r.avg_value, n: r.n }; })
        .sort(function (a, b) { return (b.avg || 0) - (a.avg || 0); });
    });
  }

  var MAX_SAMPLE_ROWS = 2000;
  var PAGE_SIZE = 500;
  function fetchSample(metric, filters) {
    // mode=rows always includes server-computed ghgs_effective/ghgi_effective
    // columns (see query.mts) reflecting whatever emissions factors are
    // currently active - efParams() passes along any override, and reading
    // those columns (rather than the frozen ghg_kg/calculated_ghgi ones) for a GHG
    // metric means this always matches the aggregate charts and any future
    // export under the same filters/factors.
    var reqFilters = Object.assign({}, filters, efParams());
    var pages = Math.ceil(MAX_SAMPLE_ROWS / PAGE_SIZE);
    var calls = [];
    for (var i = 0; i < pages; i++) {
      calls.push(apiGet(Object.assign({ mode: 'rows', limit: PAGE_SIZE, offset: i * PAGE_SIZE }, reqFilters)));
    }
    var effectiveCol = metric === 'ghg_kg' ? 'ghgs_effective' : metric === 'calculated_ghgi' ? 'ghgi_effective' : null;
    return Promise.all(calls).then(function (results) {
      var values = [];
      results.forEach(function (rows) {
        if (!rows) return;
        rows.forEach(function (r) {
          var v = effectiveCol ? r[effectiveCol] : r[metric];
          if (v != null && !isNaN(v)) values.push(Number(v));
        });
      });
      return values;
    });
  }

  // ---- number formatting ----
  function fmtNum(decimals) {
    return function (n) { return (n == null || isNaN(n)) ? '—' : n.toLocaleString(undefined, { maximumFractionDigits: decimals, minimumFractionDigits: 0 }); };
  }
  var fmt0 = fmtNum(0), fmt1 = fmtNum(1);
  function fmtPct(n) { return (n == null || isNaN(n)) ? '—' : n.toFixed(1) + '%'; }

  var CATEGORY_LABELS = {
    step_achieved: function (k) { return k === '0' || k === 0 ? 'Fail' : ('Step ' + k); },
    ach_step: function (k) { return k === '0' || k === 0 ? 'Fail' : ('Step ' + k); },
    meui_step_achieved: function (k) { return k === '0' || k === 0 ? 'Fail' : ('Step ' + k); },
    tedi_step_achieved: function (k) { return k === '0' || k === 0 ? 'Fail' : ('Step ' + k); },
    el_achieved: function (k) { return 'EL-' + k; },
    has_gas: function (k) { return k; }, has_heat_pump: function (k) { return k; }, has_cooling: function (k) { return k; }
  };
  function labelFor(col, k) { return (CATEGORY_LABELS[col] || function (x) { return x; })(k); }

  // ---- drawing ----
  var tooltipEl;
  function ensureTooltip() {
    if (!tooltipEl) { tooltipEl = document.createElement('div'); tooltipEl.className = 'chart-tooltip'; tooltipEl.hidden = true; }
    return tooltipEl;
  }
  function showTooltip(container, html, px, py) {
    var tip = ensureTooltip();
    tip.innerHTML = html; tip.hidden = false; tip.style.opacity = '1';
    if (tip.parentElement !== container) {
      if (getComputedStyle(container).position === 'static') container.style.position = 'relative';
      container.appendChild(tip);
    }
    var rect = container.getBoundingClientRect();
    tip.style.left = Math.max(0, px - rect.left + 8) + 'px';
    tip.style.top = Math.max(0, py - rect.top - 28) + 'px';
  }
  function hideTooltip() { if (tooltipEl) tooltipEl.style.opacity = '0'; }

  function ensureSvg(el, width, height, label) {
    var svg = d3.select(el).select('svg');
    if (svg.empty()) svg = d3.select(el).append('svg').attr('role', 'img');
    svg.attr('width', width).attr('height', height).attr('viewBox', '0 0 ' + width + ' ' + height).attr('aria-label', label || 'Chart');
    svg.selectAll('*').remove();
    return svg;
  }
  function emptyState(svg, width, height, message) {
    svg.append('text').attr('class', 'chart-empty').attr('x', width / 2).attr('y', height / 2)
      .attr('text-anchor', 'middle').text(message || 'No data for this selection');
  }
  function loadingState(el) {
    var width = Math.max(el.clientWidth || 320, 260), height = 200;
    var svg = ensureSvg(el, width, height);
    svg.append('text').attr('class', 'chart-loading').attr('x', width / 2).attr('y', height / 2).attr('text-anchor', 'middle').text('Loading…');
  }

  function drawAvgByYearBars(el, yearRows, opts) {
    opts = opts || {};
    var width = Math.max(el.clientWidth || 320, 260);
    var height = 240;
    var margin = { top: 20, right: 12, bottom: 28, left: 50 };
    var svg = ensureSvg(el, width, height, opts.label);
    var rows = yearRows.filter(function (d) { return d[opts.key] != null; });
    if (!rows.length) { emptyState(svg, width, height); return; }
    var thresholds = opts.thresholds || [];
    // Reserve room on the right for the threshold labels, so they sit in
    // their own strip clear of the bars instead of overlapping the last one.
    if (thresholds.length) {
      thresholds.forEach(function (t) {
        t._text = t.label;
        var probe = svg.append('text').style('font-size', '0.66rem').style('visibility', 'hidden').text(t._text);
        t._width = probe.node().getComputedTextLength ? probe.node().getComputedTextLength() : t._text.length * 5.5;
        probe.remove();
      });
      margin.right = Math.max(margin.right, d3.max(thresholds, function (t) { return t._width; }) + 10);
    }
    var x = d3.scaleBand().domain(yearRows.map(function (d) { return String(d.year); })).range([margin.left, width - margin.right]).padding(0.25);
    var valCandidates = rows.map(function (d) { return d[opts.key]; }).concat(thresholds.map(function (t) { return t.value; }));
    var max = d3.max(valCandidates) || 1;
    var min = Math.min(0, d3.min(valCandidates));
    var y = d3.scaleLinear().domain([min, max * 1.18]).nice().range([height - margin.bottom, margin.top]);
    var zeroY = y(0);
    var g = svg.append('g');
    g.append('g').selectAll('line').data(y.ticks(4)).join('line')
      .attr('x1', margin.left).attr('x2', width - margin.right)
      .attr('y1', function (d) { return y(d); }).attr('y2', function (d) { return y(d); }).style('stroke', 'var(--grid-line)');
    function xLabel(d) { return state.collapseYears ? 'All years' : yearLabel(Number(d)); }
    g.append('g').attr('transform', 'translate(0,' + (height - margin.bottom) + ')')
      .call(d3.axisBottom(x).tickSize(0).tickFormat(xLabel))
      .call(function (gg) { gg.select('.domain').remove(); gg.selectAll('text').style('fill', 'var(--ink-secondary)').style('font-size', '0.68rem'); });
    g.append('g').attr('transform', 'translate(' + margin.left + ',0)')
      .call(d3.axisLeft(y).ticks(4).tickFormat(opts.valueFmt))
      .call(function (gg) { gg.select('.domain').remove(); gg.selectAll('line').remove(); gg.selectAll('text').style('fill', 'var(--ink-secondary)').style('font-size', '0.72rem'); });
    var bars = g.selectAll('rect').data(rows).join('rect')
      .attr('x', function (d) { return x(String(d.year)); }).attr('width', x.bandwidth())
      .attr('y', function (d) { return Math.min(zeroY, y(d[opts.key])); })
      .attr('height', function (d) { return Math.max(1, Math.abs(y(d[opts.key]) - zeroY)); })
      .attr('rx', 3).style('fill', 'var(--series-1)');
    bars.on('mousemove', function (event, d) {
      var line = '<b>' + (state.collapseYears ? 'All years' : yearLabel(d.year)) + '</b><br>' + opts.valueFmt(d[opts.key]) + (opts.unit ? ' ' + opts.unit : '');
      line += opts.key === 'n' ? ' homes' : (' ' + (state.stat === 'median' ? 'median' : 'avg') + ' · ' + fmt0(d.n) + ' homes');
      showTooltip(el, line, event.clientX, event.clientY);
    }).on('mouseleave', hideTooltip);

    if (thresholds.length) {
      var tg = g.append('g').attr('class', 'thresholds');
      // Lines sit at their true value; labels, in the reserved right-hand
      // strip, are nudged apart vertically if two are closer than a line of
      // text would allow, so they never overlap each other.
      var sorted = thresholds.slice().sort(function (a, b) { return b.value - a.value; });
      var minGap = 11;
      var lastLabelY = -Infinity;
      sorted.forEach(function (t) {
        var ty = y(t.value);
        tg.append('line').attr('x1', margin.left).attr('x2', width - margin.right)
          .attr('y1', ty).attr('y2', ty)
          .style('stroke', 'var(--ink-secondary)').style('stroke-dasharray', '3,3').style('stroke-width', 1);
        var labelY = Math.max(ty, lastLabelY + minGap);
        lastLabelY = labelY;
        tg.append('text').attr('x', width).attr('y', labelY - 3)
          .attr('text-anchor', 'end').style('font-size', '0.66rem').style('fill', 'var(--ink-secondary)')
          .text(t._text);
      });
    }
  }

  // Two bars per year (e.g. all-electric vs. has-gas) instead of one -
  // mirrors the BC-only dashboard's own drawFuelSplitByYearBars, used for
  // the Emissions tab's GHGs/GHG intensity charts (see renderEmissions):
  // pooling all-electric and has-gas homes into a single line would be
  // misleading since GHGs are strongly bimodal between the two groups.
  function drawFuelSplitByYearBars(el, yearRows, opts) {
    opts = opts || {};
    var width = Math.max(el.clientWidth || 320, 320);
    var height = 280;
    var margin = { top: 20, right: 12, bottom: 50, left: 46 };
    var svg = ensureSvg(el, width, height, opts.label);
    var series = opts.series; // [{ key, nKey, label, color }, ...]
    var rows = yearRows.filter(function (d) { return series.some(function (s) { return d[s.key] != null; }); });
    if (!rows.length) { emptyState(svg, width, height); return; }
    var x = d3.scaleBand().domain(rows.map(function (d) { return String(d.year); })).range([margin.left, width - margin.right]).padding(0.2);
    var x1 = d3.scaleBand().domain(series.map(function (s) { return s.key; })).range([0, x.bandwidth()]).padding(0.12);
    var allVals = [];
    rows.forEach(function (d) { series.forEach(function (s) { if (d[s.key] != null) allVals.push(d[s.key]); }); });
    var max = d3.max(allVals) || 1;
    var y = d3.scaleLinear().domain([0, max * 1.18]).nice().range([height - margin.bottom, margin.top]);
    function xLabel(d) { return state.collapseYears ? 'All years' : yearLabel(Number(d)); }
    var g = svg.append('g');
    g.append('g').selectAll('line').data(y.ticks(4)).join('line')
      .attr('x1', margin.left).attr('x2', width - margin.right)
      .attr('y1', function (d) { return y(d); }).attr('y2', function (d) { return y(d); }).style('stroke', 'var(--grid-line)');
    g.append('g').attr('transform', 'translate(0,' + (height - margin.bottom) + ')')
      .call(d3.axisBottom(x).tickSize(0).tickFormat(xLabel))
      .call(function (gg) { gg.select('.domain').remove(); gg.selectAll('text').style('fill', 'var(--ink-secondary)').style('font-size', '0.68rem'); });
    g.append('g').attr('transform', 'translate(' + margin.left + ',0)')
      .call(d3.axisLeft(y).ticks(4).tickFormat(opts.valueFmt))
      .call(function (gg) { gg.select('.domain').remove(); gg.selectAll('line').remove(); gg.selectAll('text').style('fill', 'var(--ink-secondary)').style('font-size', '0.72rem'); });

    var yearGroups = g.selectAll('g.year-col').data(rows).join('g').attr('class', 'year-col')
      .attr('transform', function (d) { return 'translate(' + x(String(d.year)) + ',0)'; });
    yearGroups.each(function (yearRow) {
      var gy = d3.select(this);
      series.forEach(function (s) {
        var v = yearRow[s.key];
        if (v == null) return;
        var bx = x1(s.key);
        var rect = gy.append('rect')
          .attr('x', bx).attr('width', x1.bandwidth())
          .attr('y', y(v)).attr('height', (height - margin.bottom) - y(v))
          .attr('rx', 2).style('fill', s.color);
        rect.on('mousemove', function (event) {
          var n = yearRow[s.nKey];
          var yl = state.collapseYears ? 'All years' : yearLabel(yearRow.year);
          showTooltip(el, '<b>' + s.label + ', ' + yl + '</b><br>' + opts.valueFmt(v) + (opts.unit ? ' ' + opts.unit : '') + (n != null ? ' · ' + fmt0(n) + ' homes' : ''), event.clientX, event.clientY);
        }).on('mouseleave', hideTooltip);
      });
    });

    var legend = d3.select(el.parentElement).select('.chart-legend');
    if (legend.empty()) legend = d3.select(el.parentElement).insert('div', '.chart-note').attr('class', 'chart-legend');
    legend.selectAll('*').remove();
    series.forEach(function (s) {
      var item = legend.append('span').attr('class', 'legend-item');
      item.append('span').attr('class', 'swatch').style('background', s.color);
      item.append('span').text(s.label);
    });
  }

  function drawStackedBars100(el, breakdown, opts) {
    opts = opts || {};
    var width = Math.max(el.clientWidth || 320, 280);
    var height = 270;
    var margin = { top: 14, right: 12, bottom: 28, left: 40 };
    var svg = ensureSvg(el, width, height, opts.label);
    if (!breakdown.years.length) { emptyState(svg, width, height); return; }
    var x = d3.scaleBand().domain(breakdown.years.map(String)).range([margin.left, width - margin.right]).padding(0.22);
    var y = d3.scaleLinear().domain([0, 100]).range([height - margin.bottom, margin.top]);
    var catKeys = breakdown.catKeys;
    var color = d3.scaleOrdinal().domain(catKeys).range(catKeys.map(function (_, i) { return SERIES_COLORS[i % SERIES_COLORS.length]; }));
    var g = svg.append('g');
    g.append('g').selectAll('line').data([0, 25, 50, 75, 100]).join('line')
      .attr('x1', margin.left).attr('x2', width - margin.right)
      .attr('y1', function (d) { return y(d); }).attr('y2', function (d) { return y(d); }).style('stroke', 'var(--grid-line)');
    g.append('g').attr('transform', 'translate(0,' + (height - margin.bottom) + ')')
      .call(d3.axisBottom(x).tickSize(0).tickFormat(function (d) { return state.collapseYears ? 'All years' : yearLabel(Number(d)); }))
      .call(function (gg) { gg.select('.domain').remove(); gg.selectAll('text').style('fill', 'var(--ink-secondary)').style('font-size', '0.68rem'); });
    g.append('g').attr('transform', 'translate(' + margin.left + ',0)')
      .call(d3.axisLeft(y).tickValues([0, 50, 100]).tickFormat(function (d) { return d + '%'; }))
      .call(function (gg) { gg.select('.domain').remove(); gg.selectAll('line').remove(); gg.selectAll('text').style('fill', 'var(--ink-secondary)').style('font-size', '0.72rem'); });
    var yearGroups = g.selectAll('g.year-col').data(breakdown.rows).join('g').attr('class', 'year-col')
      .attr('transform', function (d) { return 'translate(' + x(String(d.year)) + ',0)'; });
    yearGroups.each(function (yearData) {
      var gy = d3.select(this);
      var cum = 0;
      yearData.segs.forEach(function (seg) {
        var y0 = cum, y1 = cum + seg.pct;
        cum = y1;
        if (!seg.count) return;
        var rect = gy.append('rect')
          .attr('x', 1).attr('width', Math.max(0, x.bandwidth() - 2))
          .attr('y', y(y1)).attr('height', Math.max(0, y(y0) - y(y1)) - 1)
          .style('fill', color(seg.category));
        rect.on('mousemove', function (event) {
          var yl = state.collapseYears ? 'All years' : yearLabel(yearData.year);
          showTooltip(el, '<b>' + (opts.labelFn ? opts.labelFn(seg.category) : seg.category) + ', ' + yl + '</b><br>' + seg.pct.toFixed(1) + '% (' + fmt0(seg.count) + ' homes)', event.clientX, event.clientY);
        }).on('mouseleave', hideTooltip);
      });
    });
    var legend = d3.select(el.parentElement).select('.chart-legend');
    if (legend.empty()) legend = d3.select(el.parentElement).insert('div', '.chart-note').attr('class', 'chart-legend');
    legend.selectAll('*').remove();
    catKeys.forEach(function (c) {
      var item = legend.append('span').attr('class', 'legend-item');
      item.append('span').attr('class', 'swatch').style('background', color(c));
      item.append('span').text(opts.labelFn ? opts.labelFn(c) : c);
    });
  }

  function drawHBars(el, rows, opts) {
    opts = opts || {};
    var width = Math.max(el.clientWidth || 320, 260);
    var rowH = 28;
    var height = Math.max(60, rows.length * rowH + 20);
    var svg = ensureSvg(el, width, height, opts.label);
    if (!rows.length) { emptyState(svg, width, height); return; }
    var labelW = Math.min(width * 0.32, 160);
    var valueW = 70;
    var left = labelW + 10;
    var right = width - valueW - 10;
    var max = d3.max(rows, function (d) { return d.avg; }) || 1;
    var x = d3.scaleLinear().domain([0, max]).range([0, right - left]);
    var g = svg.append('g');
    var rowSel = g.selectAll('g.hbar-row').data(rows).join('g').attr('class', 'hbar-row')
      .attr('transform', function (d, i) { return 'translate(0,' + (i * rowH + 6) + ')'; });
    rowSel.append('text').attr('x', labelW).attr('y', rowH / 2).attr('dy', '0.32em').attr('text-anchor', 'end')
      .style('fill', 'var(--ink-primary)').style('font-size', '0.78rem').text(function (d) { return d.label; });
    var bars = rowSel.append('rect')
      .attr('x', left).attr('y', 3).attr('height', rowH - 10)
      .attr('width', function (d) { return Math.max(1, x(d.avg)); })
      .style('fill', 'var(--series-1)').attr('rx', 3);
    rowSel.append('text').attr('x', function (d) { return left + x(d.avg) + 6; }).attr('y', rowH / 2).attr('dy', '0.32em')
      .style('fill', 'var(--ink-secondary)').style('font-size', '0.76rem')
      .text(function (d) { return opts.valueFmt(d.avg); });
    bars.on('mousemove', function (event, d) {
      showTooltip(el, '<b>' + d.label + '</b><br>' + opts.valueFmt(d.avg) + ' avg · ' + fmt0(d.n) + ' homes', event.clientX, event.clientY);
    }).on('mouseleave', hideTooltip);
  }

  function drawHistogram(el, values, opts) {
    opts = opts || {};
    var width = Math.max(el.clientWidth || 320, 280);
    var height = 260;
    var margin = { top: 16, right: 14, bottom: 30, left: 44 };
    var svg = ensureSvg(el, width, height, opts.label);
    if (!values.length) { emptyState(svg, width, height); return; }
    var x = d3.scaleLinear().domain(d3.extent(values)).nice().range([margin.left, width - margin.right]);
    var bins = d3.bin().domain(x.domain()).thresholds(24)(values);
    var y = d3.scaleLinear().domain([0, d3.max(bins, function (b) { return b.length; }) || 1]).nice().range([height - margin.bottom, margin.top]);
    var g = svg.append('g');
    g.append('g').attr('transform', 'translate(0,' + (height - margin.bottom) + ')')
      .call(d3.axisBottom(x).ticks(6).tickFormat(opts.valueFmt))
      .call(function (gg) { gg.select('.domain').remove(); gg.selectAll('text').style('fill', 'var(--ink-secondary)').style('font-size', '0.68rem'); });
    g.append('g').attr('transform', 'translate(' + margin.left + ',0)')
      .call(d3.axisLeft(y).ticks(4))
      .call(function (gg) { gg.select('.domain').remove(); gg.selectAll('line').remove(); gg.selectAll('text').style('fill', 'var(--ink-secondary)').style('font-size', '0.72rem'); });
    var bars = g.selectAll('rect').data(bins).join('rect')
      .attr('x', function (d) { return x(d.x0) + 1; })
      .attr('width', function (d) { return Math.max(0, x(d.x1) - x(d.x0) - 2); })
      .attr('y', function (d) { return y(d.length); })
      .attr('height', function (d) { return y(0) - y(d.length); })
      .attr('rx', 2).style('fill', 'var(--series-3)');
    bars.on('mousemove', function (event, d) {
      showTooltip(el, '<b>' + opts.valueFmt(d.x0) + '–' + opts.valueFmt(d.x1) + '</b><br>' + fmt0(d.length) + ' homes in sample', event.clientX, event.clientY);
    }).on('mouseleave', hideTooltip);
  }

  function drawChoropleth(el, legendEl, geo, dataByProvince, opts) {
    opts = opts || {};
    var width = Math.max(el.clientWidth || 420, 320);
    var height = Math.round(width * 0.72);
    var svg = ensureSvg(el, width, height, opts.label);
    var projection = d3.geoMercator().fitSize([width - 10, height - 10], geo);
    var path = d3.geoPath().projection(projection);
    var values = Object.keys(dataByProvince).map(function (k) { return dataByProvince[k].avg; }).filter(function (v) { return v != null; });
    var colorScale = d3.scaleLinear().domain(d3.extent(values).length ? d3.extent(values) : [0, 1])
      .range(['#1b3a6b', '#338ced']).interpolate(d3.interpolateRgb);
    var g = svg.append('g').attr('transform', 'translate(5,5)');
    g.selectAll('path').data(geo.features).join('path')
      .attr('class', function (d) { return 'province-shape' + (dataByProvince[d.properties.code] ? '' : ' no-data'); })
      .attr('d', path)
      .style('fill', function (d) {
        var v = dataByProvince[d.properties.code];
        return (v && v.avg != null) ? colorScale(v.avg) : null;
      })
      .on('mousemove', function (event, d) {
        var v = dataByProvince[d.properties.code];
        var html = '<b>' + d.properties.name + '</b>' + (v && v.avg != null ? ('<br>' + opts.valueFmt(v.avg) + ' avg · ' + fmt0(v.n) + ' homes') : '<br>No data');
        showTooltip(el, html, event.clientX, event.clientY);
      }).on('mouseleave', hideTooltip);
    legendEl.innerHTML = '';
    if (values.length) {
      var ext = d3.extent(values);
      var ramp = document.createElement('div'); ramp.className = 'map-ramp';
      ramp.style.background = 'linear-gradient(90deg, #1b3a6b, #338ced)';
      legendEl.appendChild(ramp);
      var row = document.createElement('div'); row.style.display = 'flex'; row.style.justifyContent = 'space-between';
      row.innerHTML = '<span>' + opts.valueFmt(ext[0]) + '</span><span>' + opts.valueFmt(ext[1]) + '</span>';
      legendEl.appendChild(row);
    }
  }

  // ---- metric registry (shared by Comparisons + Map tabs) ----
  var METRICS = [
    { key: 'ghg_kg', label: 'GHG emissions (kg CO2e/yr)', fmt: fmt0 },
    { key: 'calculated_ghgi', label: 'GHG intensity (kg CO2e/m²/yr)', fmt: fmt1 },
    { key: 'calculated_meui', label: 'MEUI (kWh/m²/yr)', fmt: fmt1 },
    { key: 'calculated_tedi', label: 'TEDI (kWh/m²/yr)', fmt: fmt1 },
    { key: 'rounded_ach', label: 'Airtightness (ACH50)', fmt: fmt1 },
    { key: 'HEATEDFLOORAREA', label: 'Heated floor area (m²)', fmt: fmt0 },
    { key: 'step_achieved', label: 'Overall step achieved', fmt: fmt1 }
  ];

  // ---- chart render functions per tab ----
  function renderOverview() {
    var filters = currentFilters();
    var box1 = document.getElementById('chartEntryCount'); loadingState(box1);
    fetchAvgByYear('HEATEDFLOORAREA', filters).then(function (rows) {
      drawAvgByYearBars(box1, rows, { key: 'n', valueFmt: fmt0, label: 'Entries by year' });
      var total = rows.reduce(function (sum, r) { return sum + (r.n || 0); }, 0);
      document.getElementById('kpiTotalEntries').textContent = fmt0(total);
    });
    var box2 = document.getElementById('chartOverallStep'); loadingState(box2);
    fetchCategoryByYear('step_achieved', filters, { catOrder: ['0', '1', '2', '3', '4', '5'] }).then(function (b) {
      drawStackedBars100(box2, b, { labelFn: function (k) { return labelFor('step_achieved', k); }, label: 'Overall step by year' });
    });
    var box3 = document.getElementById('chartFloorAreaAvg'); loadingState(box3);
    fetchAvgByYear('HEATEDFLOORAREA', filters).then(function (rows) {
      // HEATEDFLOORAREA is stored in m² - converted here (not in the query)
      // since every other consumer of this metric (the Entries-by-year
      // count above, the Comparisons/Map metric registry) still wants m².
      rows.forEach(function (r) { if (r.avg != null) r.avg = r.avg * SQFT_PER_SQM; });
      drawAvgByYearBars(box3, rows, { key: 'avg', valueFmt: fmt0, unit: 'ft²', label: 'Avg floor area by year' });
    });
    // EGHDESHTLOSS/ERSDesCoolLoss are stored in watts - HOT2000's native
    // unit - converted here to BTU/h (not in the query itself, since
    // AVG(W)*BTUH_PER_WATT === AVG(W*BTUH_PER_WATT), so this is exact, not
    // an approximation). The per-floor-area charts below convert the same
    // way, then divide by SQFT_PER_SQM to go from a per-m\u00b2 to a per-ft\u00b2 basis.
    var box4 = document.getElementById('chartDesignHeatLossAvg'); loadingState(box4);
    fetchAvgByYear('EGHDESHTLOSS', filters).then(function (rows) {
      rows.forEach(function (r) { if (r.avg != null) r.avg = r.avg * BTUH_PER_WATT; });
      drawAvgByYearBars(box4, rows, { key: 'avg', valueFmt: fmt0, unit: 'BTU/h', label: 'Avg design heat loss by year' });
    });
    var box5 = document.getElementById('chartDesignCoolLoadAvg'); loadingState(box5);
    fetchAvgByYear('ERSDesCoolLoss', filters).then(function (rows) {
      rows.forEach(function (r) { if (r.avg != null) r.avg = r.avg * BTUH_PER_WATT; });
      drawAvgByYearBars(box5, rows, { key: 'avg', valueFmt: fmt0, unit: 'BTU/h', label: 'Avg design heat gain by year' });
    });
    var box6 = document.getElementById('chartDesignHeatLossPerAreaAvg'); loadingState(box6);
    fetchAvgByYear('design_heat_loss_per_area', filters).then(function (rows) {
      rows.forEach(function (r) { if (r.avg != null) r.avg = r.avg * BTUH_PER_WATT / SQFT_PER_SQM; });
      drawAvgByYearBars(box6, rows, { key: 'avg', valueFmt: fmt1, unit: 'BTU/h/ft²', label: 'Avg design heat loss per floor area by year' });
    });
    var box7 = document.getElementById('chartDesignCoolLoadPerAreaAvg'); loadingState(box7);
    fetchAvgByYear('design_cool_load_per_area', filters).then(function (rows) {
      rows.forEach(function (r) { if (r.avg != null) r.avg = r.avg * BTUH_PER_WATT / SQFT_PER_SQM; });
      drawAvgByYearBars(box7, rows, { key: 'avg', valueFmt: fmt1, unit: 'BTU/h/ft²', label: 'Avg design heat gain per floor area by year' });
    });
  }

  function renderAirtightness() {
    var filters = currentFilters();
    fetchAvgByYear('rounded_ach', filters).then(function (rows) {
      var last = rows[rows.length - 1];
      document.getElementById('kpiAch').textContent = last ? fmt1(last.avg) : '—';
      drawAvgByYearBars(document.getElementById('chartAchAvg'), rows, { key: 'avg', valueFmt: fmt1, unit: 'ACH50', label: 'Avg ACH50 by year', thresholds: ACH_STEP_THRESHOLDS });
    });
    loadingState(document.getElementById('chartAchStep'));
    fetchCategoryByYear('ach_step', filters, { catOrder: ['0', '1', '2', '3', '4', '5'] }).then(function (b) {
      drawStackedBars100(document.getElementById('chartAchStep'), b, { labelFn: function (k) { return labelFor('ach_step', k); }, label: 'Airtightness step by year' });
    });
    loadingState(document.getElementById('chartNlaAvg'));
    fetchAvgByYear('NLA', filters).then(function (rows) { drawAvgByYearBars(document.getElementById('chartNlaAvg'), rows, { key: 'avg', valueFmt: fmt1, label: 'Avg NLA by year', thresholds: NLA_STEP_THRESHOLDS }); });
    loadingState(document.getElementById('chartNlrAvg'));
    fetchAvgByYear('calculated_nlr', filters).then(function (rows) { drawAvgByYearBars(document.getElementById('chartNlrAvg'), rows, { key: 'avg', valueFmt: fmt1, label: 'Avg NLR by year', thresholds: NLR_STEP_THRESHOLDS }); });
  }

  function renderMeui() {
    var filters = currentFilters();
    fetchAvgByYear('calculated_meui', filters).then(function (rows) {
      var last = rows[rows.length - 1];
      document.getElementById('kpiMeui').textContent = last ? fmt1(last.avg) : '—';
      drawAvgByYearBars(document.getElementById('chartMeuiAvg'), rows, { key: 'avg', valueFmt: fmt1, unit: 'kWh/m²/yr', label: 'Avg MEUI by year' });
    });
    loadingState(document.getElementById('chartMeuiStep'));
    fetchCategoryByYear('meui_step_achieved', filters, { catOrder: ['0', '1', '2', '3', '4', '5'] }).then(function (b) {
      drawStackedBars100(document.getElementById('chartMeuiStep'), b, { labelFn: function (k) { return labelFor('meui_step_achieved', k); }, label: 'MEUI step by year' });
    });
    loadingState(document.getElementById('chartMeuiImpAvg'));
    fetchAvgByYear('calculated_meui_pct_improvement', filters).then(function (rows) {
      drawAvgByYearBars(document.getElementById('chartMeuiImpAvg'), rows, { key: 'avg', valueFmt: function (n) { return fmt1(n) + '%'; }, label: 'Avg MEUI % improvement by year' });
    });
  }

  function renderTedi() {
    var filters = currentFilters();
    fetchAvgByYear('calculated_tedi', filters).then(function (rows) {
      var last = rows[rows.length - 1];
      document.getElementById('kpiTedi').textContent = last ? fmt1(last.avg) : '—';
      drawAvgByYearBars(document.getElementById('chartTediAvg'), rows, { key: 'avg', valueFmt: fmt1, unit: 'kWh/m²/yr', label: 'Avg TEDI by year' });
    });
    loadingState(document.getElementById('chartTediStep'));
    fetchCategoryByYear('tedi_step_achieved', filters, { catOrder: ['0', '1', '2', '3', '4', '5'] }).then(function (b) {
      drawStackedBars100(document.getElementById('chartTediStep'), b, { labelFn: function (k) { return labelFor('tedi_step_achieved', k); }, label: 'TEDI step by year' });
    });
    loadingState(document.getElementById('chartTediImpAvg'));
    fetchAvgByYear('calculated_tedi_pct_imp', filters).then(function (rows) {
      drawAvgByYearBars(document.getElementById('chartTediImpAvg'), rows, { key: 'avg', valueFmt: function (n) { return fmt1(n) + '%'; }, label: 'Avg TEDI % improvement by year' });
    });
  }

  function renderEmissions() {
    var filters = currentFilters();
    // GHGs/GHG intensity are split into all-electric vs. has-gas homes
    // (matching the BC-only dashboard's own Emissions tab) rather than
    // pooled into one line - GHGs are strongly bimodal between the two
    // groups, so a single pooled average is misleading. The KPI tile still
    // shows the overall pooled average (one headline number, not a split).
    fetchAvgByYear('ghg_kg', applyCustomFactors(filters, 'ghg_kg')).then(function (rows) {
      var last = rows[rows.length - 1];
      document.getElementById('kpiGhg').textContent = last ? fmt0(last.avg) : '—';
    });
    loadingState(document.getElementById('chartGhgAvg'));
    fetchFuelSplitByYear('ghg_kg', applyCustomFactors(filters, 'ghg_kg')).then(function (rows) {
      var series = [
        { key: 'electric', nKey: 'electricN', label: 'All-electric', color: FUEL_SPLIT_COLORS.electric },
        { key: 'gas', nKey: 'gasN', label: 'Has gas', color: FUEL_SPLIT_COLORS.gas }
      ];
      drawFuelSplitByYearBars(document.getElementById('chartGhgAvg'), rows, { valueFmt: fmt0, unit: 'kg CO2e/yr', series: series, label: 'Avg GHGs by year - all-electric vs. has gas' });
    });
    loadingState(document.getElementById('chartGhgIntensityAvg'));
    fetchFuelSplitByYear('calculated_ghgi', applyCustomFactors(filters, 'calculated_ghgi')).then(function (rows) {
      var series = [
        { key: 'electric', nKey: 'electricN', label: 'All-electric', color: FUEL_SPLIT_COLORS.electric },
        { key: 'gas', nKey: 'gasN', label: 'Has gas', color: FUEL_SPLIT_COLORS.gas }
      ];
      drawFuelSplitByYearBars(document.getElementById('chartGhgIntensityAvg'), rows, { valueFmt: fmt1, unit: 'kg CO2e/m²/yr', series: series, label: 'Avg GHG intensity by year - all-electric vs. has gas' });
    });
    loadingState(document.getElementById('chartElStep'));
    fetchCategoryByYear('el_achieved', filters).then(function (b) {
      drawStackedBars100(document.getElementById('chartElStep'), b, { labelFn: function (k) { return labelFor('el_achieved', k); }, label: 'Emissions level by year' });
    });
    loadingState(document.getElementById('chartFossilFuel'));
    fetchCategoryByYear('has_gas', filters, { catOrder: ['Yes', 'No'] }).then(function (b) {
      drawStackedBars100(document.getElementById('chartFossilFuel'), b, { label: 'Fossil fuel system by year' });
    });
  }

  var DHW_SECONDARY_COMBO_ORDER = ['Both electric', 'Both gas/propane', 'Gas/propane primary, electric secondary', 'Electric primary, gas/propane secondary'];
  var DHW_SECONDARY_COMBO_DISPLAY = {
    'Both electric': { label: 'Both electric' },
    'Both gas/propane': { label: 'Both gas/propane' },
    'Gas/propane primary, electric secondary': { label: 'Gas/propane primary \u2192 electric secondary' },
    'Electric primary, gas/propane secondary': { label: 'Electric primary \u2192 gas/propane secondary' }
  };
  function renderDhw() {
    var filters = currentFilters();
    loadingState(document.getElementById('chartDhwFuel'));
    fetchCategoryByYear('PDHWFUEL', filters).then(function (b) {
      drawStackedBars100(document.getElementById('chartDhwFuel'), b, { label: 'DHW fuel by year' });
    });
    loadingState(document.getElementById('chartDhwTypeGroup'));
    fetchCategoryByYear('dhw_type_group', filters).then(function (b) {
      drawStackedBars100(document.getElementById('chartDhwTypeGroup'), b, { label: 'Water heater type by year', legendCols: 2 });
    });
    var box = document.getElementById('chartDhwSecondaryCombo'); loadingState(box);
    apiGet(Object.assign({ mode: 'aggregate', group_by: 'dhw_secondary_combo', metric: 'HEATEDFLOORAREA' }, filters)).then(function (rows) {
      rows = rows || [];
      var byKey = {}; rows.forEach(function (r) { if (r.group_value != null) byKey[r.group_value] = r.n; });
      var total = DHW_SECONDARY_COMBO_ORDER.reduce(function (a, k) { return a + (byKey[k] || 0); }, 0);
      var homeCount = rows.reduce(function (a, r) { return a + r.n; }, 0); // includes the (excluded) null bucket
      var barRows = DHW_SECONDARY_COMBO_ORDER.filter(function (k) { return byKey[k]; }).map(function (k) {
        return { label: DHW_SECONDARY_COMBO_DISPLAY[k].label, avg: byKey[k], n: byKey[k] };
      });
      drawHBars(box, barRows, { valueFmt: fmt0, label: 'Secondary water heater fuel mix' });
      document.getElementById('dhwSecondaryNote').textContent = homeCount
        ? fmt1(100 * total / homeCount) + '% of homes (' + fmt0(total) + ' of ' + fmt0(homeCount) + ') have a secondary water heater with a known fuel. ' +
          '\u201cPrimary \u2192 secondary\u201d means the first fuel named is the main water heater and the second is the backup/second unit.'
        : 'No homes with a secondary water heater in the current selection.';
    });
  }

  function renderHeating() {
    var filters = currentFilters();
    loadingState(document.getElementById('chartHeatPumpByYear'));
    fetchCategoryByYear('has_heat_pump', filters, { catOrder: ['Yes', 'No'] }).then(function (b) {
      drawStackedBars100(document.getElementById('chartHeatPumpByYear'), b, { label: 'Heat pump adoption by year' });
    });
    loadingState(document.getElementById('chartCoolingByYear'));
    fetchCategoryByYear('has_cooling', filters, { catOrder: ['Yes', 'No'] }).then(function (b) {
      drawStackedBars100(document.getElementById('chartCoolingByYear'), b, { label: 'Cooling adoption by year' });
    });
    loadingState(document.getElementById('chartHeatingSystem'));
    fetchCategoryByYear('primary_heating_system', filters).then(function (b) {
      drawStackedBars100(document.getElementById('chartHeatingSystem'), b, { label: 'Primary heating system by year' });
    });
    loadingState(document.getElementById('chartHeatingFuel'));
    fetchCategoryByYear('primary_space_heating_fuel', filters).then(function (b) {
      drawStackedBars100(document.getElementById('chartHeatingFuel'), b, { label: 'Primary heating fuel by year' });
    });
  }

  function currentComparisonMetric() {
    var sel = document.getElementById('comparisonMetric');
    return METRICS.filter(function (m) { return m.key === sel.value; })[0] || METRICS[0];
  }
  function renderComparisons() {
    var metric = currentComparisonMetric();
    var box1 = document.getElementById('chartProvinceComparison'); loadingState(box1);
    fetchProvinceComparison(metric.key).then(function (rows) {
      drawHBars(box1, rows, { valueFmt: metric.fmt, label: 'Province comparison: ' + metric.label });
    });
    var box2 = document.getElementById('chartDistribution'); loadingState(box2);
    document.getElementById('distributionNote').textContent =
      'Spread of ' + metric.label + ' across a sample of up to ' + MAX_SAMPLE_ROWS.toLocaleString() + ' matching homes, not just the yearly average.';
    fetchSample(metric.key, currentFilters()).then(function (values) {
      drawHistogram(box2, values, { valueFmt: metric.fmt, label: 'Distribution: ' + metric.label });
    });
  }

  function currentMapMetric() {
    var sel = document.getElementById('mapMetric');
    return METRICS.filter(function (m) { return m.key === sel.value; })[0] || METRICS[0];
  }
  var canadaGeo = null;
  function renderMap() {
    var metric = currentMapMetric();
    var el = document.getElementById('chartMap'), legendEl = document.getElementById('mapLegend');
    loadingState(el);
    var geoPromise = canadaGeo ? Promise.resolve(canadaGeo) : fetch('canada-provinces.json').then(function (r) { return r.json(); }).then(function (g) { canadaGeo = g; return g; });
    Promise.all([geoPromise, fetchProvinceComparison(metric.key)]).then(function (res) {
      var geo = res[0], rows = res[1];
      var byProvince = {};
      rows.forEach(function (r) { byProvince[r.province] = { avg: r.avg, n: r.n }; });
      drawChoropleth(el, legendEl, geo, byProvince, { valueFmt: metric.fmt, label: 'Map: ' + metric.label });
    });
  }

  var TAB_RENDERERS = {
    overview: renderOverview, airtightness: renderAirtightness, meui: renderMeui, tedi: renderTedi,
    emissions: renderEmissions, heating: renderHeating, dhw: renderDhw, comparisons: renderComparisons, map: renderMap
  };
  var renderedTabs = {};

  function renderActiveTab(force) {
    var activeBtn = document.querySelector('.tab-btn.active');
    var tab = activeBtn ? activeBtn.getAttribute('data-tab') : 'overview';
    if (force) renderedTabs = {};
    if (renderedTabs[tab]) return;
    renderedTabs[tab] = true;
    (TAB_RENDERERS[tab] || function () {})();
  }

  // Per-home detail charts only mean something once a single province is in
  // view - at "All of Canada" they stay locked and the dashboard shows just
  // the high-level overview/comparison/map tabs, per Liam's request.
  var DETAIL_TABS = ['airtightness', 'meui', 'tedi', 'emissions', 'heating', 'dhw'];
  function applyScopeGate() {
    var locked = !state.province;
    var note = document.getElementById('scopeGateNote');
    note.hidden = !locked;
    if (locked) note.textContent = 'Showing all of Canada at a high level. Select a province or territory above for detailed Airtightness, MEUI, TEDI, Emissions, Heating & cooling and Water heating charts.';
    var activeTab = null;
    document.querySelectorAll('.tab-btn').forEach(function (btn) {
      var tab = btn.getAttribute('data-tab');
      var isDetail = DETAIL_TABS.indexOf(tab) !== -1;
      btn.disabled = locked && isDetail;
      btn.classList.toggle('locked', locked && isDetail);
      if (btn.classList.contains('active')) activeTab = tab;
    });
    if (locked && DETAIL_TABS.indexOf(activeTab) !== -1) {
      var overviewBtn = document.querySelector('.tab-btn[data-tab="overview"]');
      document.querySelectorAll('.tab-btn').forEach(function (b) { b.classList.remove('active'); });
      overviewBtn.classList.add('active');
      document.querySelectorAll('.tab-panel').forEach(function (p) { p.hidden = (p.getAttribute('data-panel') !== 'overview'); });
      renderActiveTab();
    }
  }

  // ---- filter + tab wiring ----
  function populateSelect(el, options, selected) {
    el.innerHTML = '';
    options.forEach(function (opt) {
      var o = document.createElement('option'); o.value = opt[0]; o.textContent = opt[1];
      if (opt[0] === selected) o.selected = true;
      el.appendChild(o);
    });
  }

  // Every chart-card heading's original text, cached once up front, so "by
  // year" can be stripped (Collapse years on) and the "Avg."/"Median" prefix
  // swapped (Statistic filter) without losing information on repeated
  // toggles - mirrors the BC-only dashboard's own convention, applied here
  // to every heading rather than a hand-picked id list, since the two
  // substitutions are no-ops on any heading that doesn't match.
  document.querySelectorAll('.chart-card h3').forEach(function (h3) {
    h3.setAttribute('data-full-title', h3.textContent);
  });
  function updateChartTitles() {
    var statPrefix = state.stat === 'median' ? 'Median' : 'Avg.';
    document.querySelectorAll('.chart-card h3[data-full-title]').forEach(function (h3) {
      var text = h3.getAttribute('data-full-title');
      if (state.collapseYears) text = text.replace(/,?\s*by year\b/i, '');
      text = text.replace(/^Avg\.(?=\s)/, statPrefix);
      h3.textContent = text;
    });
    document.getElementById('statHint').hidden = state.stat !== 'median';
  }

  function onFiltersChanged() {
    clearCache();
    renderedTabs = {};
    applyScopeGate();
    updateChartTitles();
    renderActiveTab();
    updateSubtitle();
  }

  var YEAR_BASIS_LABEL = { year_entry: 'entry date', year_built: 'year built' };
  function updateSubtitle() {
    var scope = state.province ? PROVINCE_NAME[state.province] : 'All of Canada';
    document.getElementById('subtitle').textContent =
      scope + ' · ' + yearLabel(state.yearFrom) + '–' + yearLabel(state.yearTo) +
      ' (by ' + YEAR_BASIS_LABEL[state.yearBasis] + ')' +
      (state.evalType ? ' · filtered by evaluation type' : '');
  }

  function initFilters() {
    populateSelect(document.getElementById('provinceFilter'), PROVINCES, state.province);
    document.getElementById('provinceFilter').addEventListener('change', function (e) { state.province = e.target.value; onFiltersChanged(); refreshScopePills(); });
    document.getElementById('evalTypeFilter').addEventListener('change', function (e) { state.evalType = e.target.value; onFiltersChanged(); });

    document.getElementById('yearBasisFilter').value = state.yearBasis;
    document.getElementById('yearBasisFilter').addEventListener('change', function (e) { state.yearBasis = e.target.value; onFiltersChanged(); });

    var buildingTypes = [['', 'All building types'], ['Single Detached', 'Single detached'], ['Multi-unit: Row/townhouse', 'Row / townhouse'], ['Multi-unit: Whole building', 'Multi-unit (whole building)'], ['Multi-unit: Individual unit', 'Multi-unit (individual unit)']];
    populateSelect(document.getElementById('buildingTypeFilter'), buildingTypes, '');
    document.getElementById('buildingTypeFilter').addEventListener('change', function (e) { state.buildingType = e.target.value; onFiltersChanged(); });

    var climateZones = [['', 'All climate zones']]; for (var cz = 4; cz <= 8; cz++) climateZones.push([String(cz), 'Zone ' + cz]);
    populateSelect(document.getElementById('climateZoneFilter'), climateZones, '');
    document.getElementById('climateZoneFilter').addEventListener('change', function (e) { state.climateZone = e.target.value; onFiltersChanged(); });

    document.getElementById('stepAchievedFilter').addEventListener('change', function (e) { state.stepAchieved = e.target.value; onFiltersChanged(); });
    document.getElementById('murbFilter').addEventListener('change', function (e) { state.murb = e.target.value; onFiltersChanged(); });

    var years = []; for (var y = MIN_YEAR; y <= MAX_YEAR; y++) years.push([String(y), yearLabel(y)]);
    populateSelect(document.getElementById('yearFromFilter'), years, String(state.yearFrom));
    populateSelect(document.getElementById('yearToFilter'), years, String(state.yearTo));
    document.getElementById('yearFromFilter').addEventListener('change', function (e) { state.yearFrom = Number(e.target.value); onFiltersChanged(); });
    document.getElementById('yearToFilter').addEventListener('change', function (e) { state.yearTo = Number(e.target.value); onFiltersChanged(); });

    document.getElementById('statFilter').value = state.stat;
    document.getElementById('statFilter').addEventListener('change', function (e) { state.stat = e.target.value; onFiltersChanged(); });
    document.getElementById('collapseYearsFilter').checked = state.collapseYears;
    document.getElementById('collapseYearsFilter').addEventListener('change', function (e) { state.collapseYears = e.target.checked; onFiltersChanged(); });

    document.getElementById('resetFilters').addEventListener('click', function () {
      state = Object.assign({}, state, {
        province: 'BC', evalType: '', buildingType: '', climateZone: '', murb: '', stepAchieved: '',
        yearBasis: 'year_built', yearFrom: MIN_YEAR, yearTo: MAX_YEAR,
        stat: 'mean', collapseYears: false,
      });
      document.getElementById('provinceFilter').value = 'BC';
      document.getElementById('evalTypeFilter').value = '';
      document.getElementById('buildingTypeFilter').value = '';
      document.getElementById('climateZoneFilter').value = '';
      document.getElementById('stepAchievedFilter').value = '';
      document.getElementById('murbFilter').value = '';
      document.getElementById('yearBasisFilter').value = 'year_built';
      document.getElementById('yearFromFilter').value = String(MIN_YEAR);
      document.getElementById('yearToFilter').value = String(MAX_YEAR);
      document.getElementById('statFilter').value = 'mean';
      document.getElementById('collapseYearsFilter').checked = false;
      onFiltersChanged(); refreshScopePills();
    });

    populateSelect(document.getElementById('comparisonMetric'), METRICS.map(function (m) { return [m.key, m.label]; }), METRICS[0].key);
    document.getElementById('comparisonMetric').addEventListener('change', function () { renderedTabs.comparisons = false; renderActiveTab(); });
    populateSelect(document.getElementById('mapMetric'), METRICS.map(function (m) { return [m.key, m.label]; }), METRICS[0].key);
    document.getElementById('mapMetric').addEventListener('change', function () { renderedTabs.map = false; renderActiveTab(); });
  }

  function refreshEfHint() {
    var hint = document.getElementById('efToggleHint');
    var active = customFactorsActive();
    hint.textContent = active ? 'Custom factors in use' : 'Default factors (province-specific electricity)';
    hint.classList.toggle('custom', active);
  }

  function initEmissionsFactors() {
    var toggle = document.getElementById('efToggle'), body = document.getElementById('efBody');
    toggle.addEventListener('click', function () {
      var expanded = toggle.getAttribute('aria-expanded') === 'true';
      toggle.setAttribute('aria-expanded', String(!expanded));
      body.hidden = expanded;
    });

    var fields = [['efElec', 'elec'], ['efGas', 'gas'], ['efPropane', 'propane'], ['efOil', 'oil']];
    fields.forEach(function (pair) {
      var input = document.getElementById(pair[0]);
      input.addEventListener('change', function () {
        var raw = input.value.trim();
        state.ef[pair[1]] = raw === '' ? null : Number(raw);
        refreshEfHint();
        onFiltersChanged();
      });
    });
    document.getElementById('efReset').addEventListener('click', function () {
      state.ef = { elec: null, gas: null, propane: null, oil: null };
      fields.forEach(function (pair) { document.getElementById(pair[0]).value = ''; });
      refreshEfHint();
      onFiltersChanged();
    });
    refreshEfHint();
  }

  var SCOPE_PILLS = [['BC', 'British Columbia'], ['', 'All of Canada'], ['ON', 'Ontario'], ['QC', 'Quebec'], ['AB', 'Alberta']];
  function refreshScopePills() {
    var row = document.getElementById('scopePillRow');
    row.innerHTML = '';
    SCOPE_PILLS.forEach(function (p) {
      var btn = document.createElement('button');
      btn.type = 'button'; btn.className = 'scope-pill' + (state.province === p[0] ? ' active' : '');
      btn.textContent = p[1];
      btn.addEventListener('click', function () {
        state.province = p[0];
        document.getElementById('provinceFilter').value = p[0];
        onFiltersChanged(); refreshScopePills();
      });
      row.appendChild(btn);
    });
  }

  function initTabs() {
    document.querySelectorAll('.tab-btn').forEach(function (btn) {
      btn.addEventListener('click', function () {
        if (btn.disabled) return;
        document.querySelectorAll('.tab-btn').forEach(function (b) { b.classList.remove('active'); });
        btn.classList.add('active');
        var tab = btn.getAttribute('data-tab');
        document.querySelectorAll('.tab-panel').forEach(function (p) { p.hidden = (p.getAttribute('data-panel') !== tab); });
        renderActiveTab();
      });
    });
  }

  document.addEventListener('DOMContentLoaded', function () {
    initFilters();
    initEmissionsFactors();
    initTabs();
    refreshScopePills();
    applyScopeGate();
    updateSubtitle();
    renderActiveTab();
  });
})();
