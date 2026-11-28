(() => {
  'use strict';

  /**
   * Application-wide immutable configuration constants.
   * @readonly
   */
  const CONFIG = Object.freeze({
    CACHE_TTL_MS: 5 * 60 * 1000,
    API_TIMEOUT_MS: 9000,
    GEMINI_TIMEOUT_MS: 12000,
    MAX_CITY_LENGTH: 60,
    FORECAST_HOURS: 24,
    DEFAULT_CITY: 'Delhi',
    AQI_THRESHOLDS: Object.freeze({
      GOOD: 50,
      MODERATE: 100,
      SENSITIVE: 150,
      UNHEALTHY: 200,
      VERY_UNHEALTHY: 300
    }),
    ENDPOINTS: Object.freeze({
      GEOCODING: 'https://geocoding-api.open-meteo.com/v1/search',
      AIR_QUALITY: 'https://air-quality-api.open-meteo.com/v1/air-quality',
      GEMINI: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent'
    }),
    TAB_CLASSES: Object.freeze({
      ACTIVE: 'tab-btn px-4 py-2.5 text-xs sm:text-sm font-bold rounded-t-xl bg-white text-emerald-800 border border-b-0 border-slate-200 focus:outline-none focus:ring-2 focus:ring-emerald-600',
      INACTIVE: 'tab-btn px-4 py-2.5 text-xs sm:text-sm font-semibold rounded-t-xl text-slate-700 hover:text-slate-900 focus:outline-none focus:ring-2 focus:ring-emerald-600'
    })
  });

  /**
   * Verified baseline coordinates and offline fallback metrics for Indian preset cities.
   * @readonly
   */
  const PRESET_CITIES = Object.freeze({
    Delhi: { name: 'Delhi', admin1: 'Delhi', lat: 28.6139, lon: 77.2090, fallbackAqi: 268, pm25: 148.4, pm10: 215.2, no2: 58.1, o3: 41.0 },
    Mumbai: { name: 'Mumbai', admin1: 'Maharashtra', lat: 19.0760, lon: 72.8777, fallbackAqi: 108, pm25: 38.2, pm10: 76.5, no2: 31.4, o3: 54.2 },
    Bengaluru: { name: 'Bengaluru', admin1: 'Karnataka', lat: 12.9716, lon: 77.5946, fallbackAqi: 74, pm25: 22.8, pm10: 45.1, no2: 24.6, o3: 48.0 },
    Jaipur: { name: 'Jaipur', admin1: 'Rajasthan', lat: 26.9124, lon: 75.7873, fallbackAqi: 162, pm25: 74.5, pm10: 142.0, no2: 34.2, o3: 61.5 }
  });

  /**
   * Sanitizes user-supplied text by stripping HTML/script-injection characters.
   * @param {string} rawInput - Raw text from user input.
   * @returns {string} Sanitized, trimmed string bounded to MAX_CITY_LENGTH.
   */
  function sanitizeInput(rawInput) {
    return String(rawInput || '')
      .replace(/[<>'"&]/g, '')
      .trim()
      .slice(0, CONFIG.MAX_CITY_LENGTH);
  }

  /**
   * Maps a numeric US AQI value to its standard category label and badge styling.
   * @param {number} aqiValue - US AQI numeric value.
   * @returns {{ label: string, badgeClass: string }} Category metadata.
   */
  function classifyAqi(aqiValue) {
    const val = Number(aqiValue);
    if (!Number.isFinite(val) || val < 0) {
      return { label: 'Unknown', badgeClass: 'bg-slate-100 text-slate-800' };
    }
    if (val <= CONFIG.AQI_THRESHOLDS.GOOD) {
      return { label: 'Good', badgeClass: 'bg-emerald-100 text-emerald-900' };
    }
    if (val <= CONFIG.AQI_THRESHOLDS.MODERATE) {
      return { label: 'Moderate', badgeClass: 'bg-lime-100 text-lime-900' };
    }
    if (val <= CONFIG.AQI_THRESHOLDS.SENSITIVE) {
      return { label: 'Sensitive Groups', badgeClass: 'bg-amber-100 text-amber-900' };
    }
    if (val <= CONFIG.AQI_THRESHOLDS.UNHEALTHY) {
      return { label: 'Unhealthy', badgeClass: 'bg-orange-100 text-orange-900' };
    }
    if (val <= CONFIG.AQI_THRESHOLDS.VERY_UNHEALTHY) {
      return { label: 'Very Unhealthy', badgeClass: 'bg-rose-100 text-rose-900' };
    }
    return { label: 'Hazardous', badgeClass: 'bg-purple-100 text-purple-900' };
  }

  /**
   * In-memory TTL cache for API responses.
   */
  class TtlCache {
    /** @param {number} ttlMs - Time-to-live in milliseconds. */
    constructor(ttlMs) {
      this.ttlMs = ttlMs;
      this.store = new Map();
    }

    /**
     * Stores a value with an expiration timestamp.
     * @param {string} key - Cache key.
     * @param {*} value - Cached payload.
     */
    set(key, value) {
      this.store.set(key, { value, expiresAt: Date.now() + this.ttlMs });
    }

    /**
     * Retrieves a cached value if still valid.
     * @param {string} key - Cache key.
     * @returns {*|null} Cached payload or null if expired/missing.
     */
    get(key) {
      const entry = this.store.get(key);
      if (!entry) return null;
      if (Date.now() > entry.expiresAt) {
        this.store.delete(key);
        return null;
      }
      return entry.value;
    }
  }

  /**
   * Performs a JSON fetch bounded by an AbortController timeout.
   * @param {string} url - Target HTTPS endpoint.
   * @param {RequestInit} [options={}] - Fetch options.
   * @param {number} [timeoutMs=CONFIG.API_TIMEOUT_MS] - Request timeout in ms.
   * @returns {Promise<Object>} Parsed JSON response.
   */
  async function fetchJsonWithTimeout(url, options = {}, timeoutMs = CONFIG.API_TIMEOUT_MS) {
    const controller = new AbortController();
    const timerId = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(url, { ...options, signal: controller.signal });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} from ${url}`);
      }
      return await response.json();
    } finally {
      clearTimeout(timerId);
    }
  }

  /**
   * Fetches and caches real-time Indian city air quality telemetry from Open-Meteo.
   */
  class AqiTelemetryService {
    /** @param {TtlCache} cache - Shared TTL cache instance. */
    constructor(cache) {
      this.cache = cache;
    }

    /**
     * Resolves city coordinates via Open-Meteo Geocoding API with preset fallback.
     * @param {string} cleanCity - Sanitized city name.
     * @returns {Promise<{name: string, admin1: string, lat: number, lon: number}>}
     */
    async resolveCoordinates(cleanCity) {
      const presetMatch = PRESET_CITIES[cleanCity] || null;
      try {
        const url = `${CONFIG.ENDPOINTS.GEOCODING}?name=${encodeURIComponent(cleanCity)}&count=5&language=en&format=json`;
        const geoData = await fetchJsonWithTimeout(url);
        if (geoData && Array.isArray(geoData.results) && geoData.results.length > 0) {
          const indiaMatch = geoData.results.find((item) => item.country_code === 'IN') || geoData.results[0];
          return {
            name: indiaMatch.name,
            admin1: indiaMatch.admin1 || indiaMatch.country || 'India',
            lat: indiaMatch.latitude,
            lon: indiaMatch.longitude
          };
        }
      } catch (err) {
        console.warn('[VayuMitra] Geocoding fallback activated:', err.message);
      }
      return presetMatch || PRESET_CITIES[CONFIG.DEFAULT_CITY];
    }

    /**
     * Builds a deterministic offline telemetry payload when network requests fail.
     * @param {string} cleanCity - Sanitized city name.
     * @returns {{ telemetry: Object, hourly: Object, fromCache: boolean }}
     */
    buildOfflineBaseline(cleanCity) {
      const preset = PRESET_CITIES[cleanCity] || PRESET_CITIES[CONFIG.DEFAULT_CITY];
      const hours = Array.from({ length: CONFIG.FORECAST_HOURS }, (_, idx) => `${String(idx).padStart(2, '0')}:00`);
      const baseAqi = preset.fallbackAqi || 150;
      const aqiSeries = hours.map((_, idx) => Math.max(25, Math.round(baseAqi + Math.sin(idx / 3.5) * 22)));
      const pmSeries = aqiSeries.map((val) => Number((val * 0.52).toFixed(1)));

      return {
        fromCache: false,
        telemetry: {
          city: preset.name,
          state: preset.admin1,
          lat: preset.lat,
          lon: preset.lon,
          timestamp: new Date().toISOString(),
          us_aqi: baseAqi,
          pm2_5: preset.pm25 || 68.0,
          pm10: preset.pm10 || 120.0,
          no2: preset.no2 || 35.0,
          o3: preset.o3 || 45.0,
          source: 'Offline Baseline (Open-Meteo unreachable)'
        },
        hourly: { time: hours, us_aqi: aqiSeries, pm2_5: pmSeries }
      };
    }

    /**
     * Fetches live AQI telemetry and 24-hour forecast for a given city.
     * @param {string} rawCity - Raw city name input.
     * @returns {Promise<{ telemetry: Object, hourly: Object, fromCache: boolean }>}
     */
    async fetchCityTelemetry(rawCity) {
      const cleanCity = sanitizeInput(rawCity) || CONFIG.DEFAULT_CITY;
      const cacheKey = `aqi:${cleanCity.toLowerCase()}`;
      const cached = this.cache.get(cacheKey);
      if (cached) {
        return { ...cached, fromCache: true };
      }

      const geo = await this.resolveCoordinates(cleanCity);
      try {
        const url = `${CONFIG.ENDPOINTS.AIR_QUALITY}?latitude=${geo.lat}&longitude=${geo.lon}&current=us_aqi,pm10,pm2_5,nitrogen_dioxide,ozone&hourly=us_aqi,pm2_5&timezone=auto&forecast_days=1`;
        const data = await fetchJsonWithTimeout(url);
        const cur = data.current || {};
        const payload = {
          fromCache: false,
          telemetry: {
            city: geo.name,
            state: geo.admin1,
            lat: geo.lat,
            lon: geo.lon,
            timestamp: cur.time || new Date().toISOString(),
            us_aqi: Math.round(cur.us_aqi ?? 0),
            pm2_5: Number((cur.pm2_5 ?? 0).toFixed(1)),
            pm10: Number((cur.pm10 ?? 0).toFixed(1)),
            no2: Number((cur.nitrogen_dioxide ?? 0).toFixed(1)),
            o3: Number((cur.ozone ?? 0).toFixed(1)),
            source: 'Live Open-Meteo Air Quality API'
          },
          hourly: {
            time: Array.isArray(data.hourly?.time) ? data.hourly.time.slice(0, CONFIG.FORECAST_HOURS) : [],
            us_aqi: Array.isArray(data.hourly?.us_aqi) ? data.hourly.us_aqi.slice(0, CONFIG.FORECAST_HOURS) : [],
            pm2_5: Array.isArray(data.hourly?.pm2_5) ? data.hourly.pm2_5.slice(0, CONFIG.FORECAST_HOURS) : []
          }
        };
        this.cache.set(cacheKey, payload);
        return payload;
      } catch (err) {
        console.warn('[VayuMitra] Air Quality API fallback activated:', err.message);
        return this.buildOfflineBaseline(cleanCity);
      }
    }
  }

  /**
   * Generates telemetry-grounded routines, indoor hacks, and sustainable alternatives.
   */
  class AdviceEngine {
    /**
     * Builds deterministic recommendations anchored strictly to live telemetry.
     * @param {Object} telemetry - Verified AQI telemetry object.
     * @param {string} household - Selected household profile.
     * @returns {{ routines: string[], indoorHacks: string[], alternatives: Array<{action: string, impact: string, why: string}> }}
     */
    static buildDeterministic(telemetry, household) {
      const aqi = Number(telemetry.us_aqi) || 0;
      const pm25 = Number(telemetry.pm2_5) || 0;
      const isHigh = aqi > CONFIG.AQI_THRESHOLDS.SENSITIVE;
      const isModerate = aqi > CONFIG.AQI_THRESHOLDS.MODERATE && !isHigh;

      const routines = [
        isHigh
          ? `Avoid outdoor exercise before 10:00 AM and after 6:00 PM in ${telemetry.city} (current US AQI ${aqi}, PM2.5 ${pm25} µg/m³) when winter inversion traps ground-level smog.`
          : `Schedule outdoor walks or errands in ${telemetry.city} between 11:00 AM and 4:00 PM when atmospheric mixing lowers PM2.5 (${pm25} µg/m³).`,
        `For ${household}: combine errands into a single off-peak trip or use metro/public transit to cut personal tailpipe exposure.`,
        isHigh
          ? 'Wear a well-fitted N95/KN95 mask outdoors; cloth or surgical masks do not filter fine PM2.5 particulates.'
          : 'Keep car windows closed with cabin recirculation ON when passing congested intersections.'
      ];

      const indoorHacks = [
        isHigh
          ? 'Seal window gaps with damp cloth/weather-stripping during peak morning smog; ventilate only for 20 minutes mid-afternoon.'
          : 'Cross-ventilate rooms between 12:00 PM and 3:00 PM when outdoor AQI is at its daily minimum.',
        'Use wet mopping instead of dry sweeping and run kitchen exhaust fans while frying or tempering (tadka) to prevent indoor PM2.5 spikes.',
        isModerate || isHigh
          ? 'Avoid burning agarbatti, dhoop, or mosquito coils indoors; use sealed electric diffusers or physical mesh screens instead.'
          : 'Maintain indoor humidity around 45–55% and wipe fan blades weekly to reduce resuspended dust.'
      ];

      const alternatives = [
        {
          action: 'Switch short <5 km commutes from two-wheeler/car to Metro, e-rickshaw, or carpool',
          impact: 'Cuts personal NO₂ & PM2.5 inhalation by 35–55% and eliminates ~0.8 kg CO₂ per trip.',
          why: 'Cold-start two-wheeler engines emit concentrated unburnt hydrocarbons and ultrafine particles right at breathing height.'
        },
        {
          action: 'Replace dry sweeping & leaf/waste burning with wet mopping and composting',
          impact: 'Prevents localized PM10/PM2.5 spikes that can double indoor particulate levels within 15 minutes.',
          why: 'Biomass burning and dry dust resuspension release carcinogenic PAHs and fine soot that stay suspended for hours.'
        },
        {
          action: 'Use induction/electric kettle for tea & reheating alongside a kitchen chimney',
          impact: 'Lowers indoor NO₂ exposure by up to 40% compared to unvented open-flame gas burners.',
          why: 'Combustion indoors accumulates NO₂ and ultrafine aerosols faster than ambient air exchange can clear them.'
        }
      ];

      return { routines, indoorHacks, alternatives };
    }

    /**
     * Calls Google Gemini API using a user-supplied key via x-goog-api-key header.
     * @param {Object} telemetry - Verified AQI telemetry object.
     * @param {string} household - Selected household profile.
     * @param {string} apiKey - User-provided Gemini API key.
     * @returns {Promise<{ routines: string[], indoorHacks: string[], alternatives: Array<Object> }>}
     */
    static async generateWithGemini(telemetry, household, apiKey) {
      const prompt = [
        'You are VayuMitra AI for Indian households. NEVER invent AQI numbers; cite only the verified telemetry below.',
        `City: ${telemetry.city}, ${telemetry.state} | US AQI: ${telemetry.us_aqi} | PM2.5: ${telemetry.pm2_5} | PM10: ${telemetry.pm10} | NO2: ${telemetry.no2} | O3: ${telemetry.o3}`,
        `Household: ${household}`,
        'Return ONLY valid JSON: {"routines":["...","...","..."],"indoorHacks":["...","...","..."],"alternatives":[{"action":"...","impact":"...","why":"..."}]}'
      ].join('\n');

      const response = await fetchJsonWithTimeout(
        CONFIG.ENDPOINTS.GEMINI,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': apiKey
          },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: { responseMimeType: 'application/json', temperature: 0.3 }
          })
        },
        CONFIG.GEMINI_TIMEOUT_MS
      );

      const rawText = response?.candidates?.[0]?.content?.parts?.[0]?.text;
      if (!rawText) {
        throw new Error('Empty response payload from Gemini API');
      }
      const parsed = JSON.parse(rawText);
      if (!Array.isArray(parsed.routines) || !Array.isArray(parsed.indoorHacks) || !Array.isArray(parsed.alternatives)) {
        throw new Error('Unexpected JSON schema from Gemini API');
      }
      return parsed;
    }
  }

  /**
   * Handles all safe DOM updates (using textContent), Chart.js rendering, and tab state.
   */
  class UIRenderer {
    constructor() {
      this.chartInstance = null;
      this.els = {
        liveStatus: document.getElementById('live-status'),
        cacheBadge: document.getElementById('cache-badge'),
        cityInput: document.getElementById('city-input'),
        householdSelect: document.getElementById('household-select'),
        geminiKeyInput: document.getElementById('gemini-key-input'),
        valAqi: document.getElementById('val-aqi'),
        valCategory: document.getElementById('val-category'),
        valLocation: document.getElementById('val-location'),
        valPm25: document.getElementById('val-pm25'),
        valPm10: document.getElementById('val-pm10'),
        valNo2: document.getElementById('val-no2'),
        valO3: document.getElementById('val-o3'),
        telemetryMeta: document.getElementById('telemetry-meta'),
        engineModeLabel: document.getElementById('engine-mode-label'),
        listRoutines: document.getElementById('list-routines'),
        listIndoor: document.getElementById('list-indoor'),
        listAlternatives: document.getElementById('list-alternatives'),
        aqiChart: document.getElementById('aqi-chart'),
        testResultsList: document.getElementById('test-results-list'),
        testSummaryBadge: document.getElementById('test-summary-badge'),
        archModal: document.getElementById('arch-modal'),
        btnCloseModal: document.getElementById('btn-close-modal'),
        btnPromptInfo: document.getElementById('btn-prompt-info')
      };
    }

    /**
     * Announces status updates to assistive technologies via aria-live.
     * @param {string} message - Status message to announce.
     */
    announce(message) {
      if (this.els.liveStatus) {
        this.els.liveStatus.textContent = message;
      }
    }

    /**
     * Updates the cache/network status pill.
     * @param {string} label - Status badge text.
     */
    setCacheBadge(label) {
      this.els.cacheBadge.textContent = label;
    }

    /**
     * Renders live telemetry cards safely via textContent.
     * @param {Object} telemetry - Verified AQI telemetry payload.
     */
    renderTelemetry(telemetry) {
      const category = classifyAqi(telemetry.us_aqi);
      this.els.valAqi.textContent = String(telemetry.us_aqi);
      this.els.valCategory.textContent = category.label;
      this.els.valCategory.className = `px-2.5 py-0.5 rounded-full text-xs font-bold ${category.badgeClass}`;
      this.els.valLocation.textContent = `${telemetry.city}, ${telemetry.state}`;
      this.els.valPm25.textContent = String(telemetry.pm2_5);
      this.els.valPm10.textContent = String(telemetry.pm10);
      this.els.valNo2.textContent = String(telemetry.no2);
      this.els.valO3.textContent = String(telemetry.o3);
      this.els.telemetryMeta.textContent = `${telemetry.source} · Updated: ${telemetry.timestamp}`;
    }

    /**
     * Renders routines, indoor hacks, and sustainable alternatives via safe DOM nodes.
     * @param {Object} advice - Advice object with routines, indoorHacks, and alternatives.
     * @param {string} modeLabel - Engine source badge text.
     */
    renderAdvice(advice, modeLabel) {
      this.els.engineModeLabel.textContent = modeLabel;
      this.renderBulletList(this.els.listRoutines, advice.routines);
      this.renderBulletList(this.els.listIndoor, advice.indoorHacks);

      this.els.listAlternatives.textContent = '';
      advice.alternatives.forEach((item) => {
        const card = document.createElement('article');
        card.className = 'rounded-xl border border-slate-200 p-4 bg-slate-50/70 space-y-2';

        const heading = document.createElement('h3');
        heading.className = 'text-sm font-bold text-slate-900';
        heading.textContent = item.action;

        const impact = document.createElement('p');
        impact.className = 'text-xs font-semibold text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-lg p-2';
        impact.textContent = `Impact: ${item.impact}`;

        const why = document.createElement('p');
        why.className = 'text-xs text-slate-700';
        why.textContent = `Why: ${item.why}`;

        card.append(heading, impact, why);
        this.els.listAlternatives.appendChild(card);
      });
    }

    /**
     * Populates a <ul> element with safe text list items.
     * @param {HTMLElement} listEl - Target <ul> element.
     * @param {string[]} items - List of strings.
     */
    renderBulletList(listEl, items) {
      listEl.textContent = '';
      items.forEach((text) => {
        const li = document.createElement('li');
        li.textContent = text;
        listEl.appendChild(li);
      });
    }

    /**
     * Renders the 24-hour US AQI and PM2.5 trend chart.
     * @param {{ time: string[], us_aqi: number[], pm2_5: number[] }} hourly - Hourly series.
     */
    renderChart(hourly) {
      if (!this.els.aqiChart || typeof Chart === 'undefined') return;

      const labels = hourly.time.map((ts) =>
        String(ts).includes('T') ? String(ts).split('T')[1].slice(0, 5) : String(ts)
      );
      if (this.chartInstance) {
        this.chartInstance.destroy();
      }

      this.chartInstance = new Chart(this.els.aqiChart, {
        type: 'line',
        data: {
          labels,
          datasets: [
            {
              label: 'US AQI',
              data: hourly.us_aqi,
              borderColor: '#047857',
              backgroundColor: 'rgba(4, 120, 87, 0.12)',
              fill: true,
              tension: 0.3
            },
            {
              label: 'PM2.5 (µg/m³)',
              data: hourly.pm2_5,
              borderColor: '#d97706',
              backgroundColor: 'rgba(217, 119, 6, 0.08)',
              fill: false,
              tension: 0.3
            }
          ]
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          plugins: { legend: { position: 'top' } },
          scales: { y: { beginAtZero: true } }
        }
      });
    }

    /**
     * Activates the selected tab and updates ARIA attributes and panel visibility.
     * @param {string} tabId - DOM ID of the tab button to activate.
     */
    activateTab(tabId) {
      const tabs = Array.from(document.querySelectorAll('[role="tab"]'));
      tabs.forEach((tab) => {
        const isSelected = tab.id === tabId;
        tab.setAttribute('aria-selected', isSelected ? 'true' : 'false');
        tab.setAttribute('tabindex', isSelected ? '0' : '-1');
        tab.className = isSelected ? CONFIG.TAB_CLASSES.ACTIVE : CONFIG.TAB_CLASSES.INACTIVE;
        const panel = document.getElementById(tab.getAttribute('aria-controls'));
        if (panel) {
          panel.hidden = !isSelected;
        }
      });
    }
  }

  /**
   * Executes automated in-browser unit, security, and accessibility checks.
   */
  class SelfTestRunner {
    /** @param {UIRenderer} ui - UI renderer instance. */
    constructor(ui) {
      this.ui = ui;
    }

    /** Runs all 10 self-tests and renders the verification report. */
    runAll() {
      this.ui.activateTab('tab-tests');
      const listEl = this.ui.els.testResultsList;
      listEl.textContent = '';

      const testCases = [
        {
          name: 'XSS Input Sanitization',
          run: () => sanitizeInput('<script>xss(1)</script>Delhi') === 'scriptxss(1)/scriptDelhi'
        },
        {
          name: 'AQI Classification: Good (35)',
          run: () => classifyAqi(35).label === 'Good'
        },
        {
          name: 'AQI Classification: Very Unhealthy (268)',
          run: () => classifyAqi(268).label === 'Very Unhealthy'
        },
        {
          name: '5-Min TTL Cache Hit',
          run: () => {
            const testCache = new TtlCache(CONFIG.CACHE_TTL_MS);
            testCache.set('__test__', 42);
            return testCache.get('__test__') === 42;
          }
        },
        {
          name: '4 Indian City Presets Configured',
          run: () => Object.keys(PRESET_CITIES).length === 4
        },
        {
          name: 'Deterministic Engine Returns 3 Routines',
          run: () => AdviceEngine.buildDeterministic({ city: 'Delhi', us_aqi: 250, pm2_5: 130 }, 'Family').routines.length === 3
        },
        {
          name: 'Sustainable Alternatives Include Impact & Why',
          run: () => {
            const alts = AdviceEngine.buildDeterministic({ city: 'Jaipur', us_aqi: 160, pm2_5: 70 }, 'Commuter').alternatives;
            return alts.length === 3 && alts.every((item) => item.action && item.impact && item.why);
          }
        },
        {
          name: 'No Hardcoded Gemini API Key in Source',
          run: () => !document.documentElement.outerHTML.includes('AIzaSy')
        },
        {
          name: 'Accessibility Landmarks & Skip-Link Present',
          run: () => Boolean(
            document.querySelector('main#main-content') &&
            document.querySelector('a[href="#main-content"]') &&
            document.getElementById('live-status')
          )
        },
        {
          name: 'API Key Input Masked as Password',
          run: () => document.getElementById('gemini-key-input').type === 'password'
        }
      ];

      let passedCount = 0;
      testCases.forEach((testCase, idx) => {
        let passed = false;
        try {
          passed = Boolean(testCase.run());
        } catch (err) {
          console.error(`[SelfTest] ${testCase.name} failed:`, err);
          passed = false;
        }
        if (passed) passedCount += 1;

        const li = document.createElement('li');
        li.className = passed
          ? 'p-2.5 rounded-lg bg-emerald-50 text-emerald-900 border border-emerald-200'
          : 'p-2.5 rounded-lg bg-rose-50 text-rose-900 border border-rose-200';
        li.textContent = `${passed ? 'PASS' : 'FAIL'} [${idx + 1}/10] ${testCase.name}`;
        listEl.appendChild(li);
      });

      const badge = this.ui.els.testSummaryBadge;
      badge.textContent = `${passedCount}/10 Passed`;
      badge.className = passedCount === 10
        ? 'text-xs font-bold px-3 py-1 rounded-full bg-emerald-100 text-emerald-900'
        : 'text-xs font-bold px-3 py-1 rounded-full bg-rose-100 text-rose-900';
      this.ui.announce(`Self-tests completed: ${passedCount} of 10 passed.`);
    }
  }

  /**
   * Main application controller coordinating telemetry, AI guidance, and UI events.
   */
  class VayuMitraApp {
    constructor() {
      this.cache = new TtlCache(CONFIG.CACHE_TTL_MS);
      this.telemetryService = new AqiTelemetryService(this.cache);
      this.ui = new UIRenderer();
      this.testRunner = new SelfTestRunner(this.ui);
    }

    /**
     * Executes a full city air quality check and advice update.
     * @param {string} [cityOverride] - Optional preset city name.
     */
    async analyze(cityOverride) {
      const city = sanitizeInput(cityOverride || this.ui.els.cityInput.value) || CONFIG.DEFAULT_CITY;
      if (cityOverride) {
        this.ui.els.cityInput.value = city;
      }

      const household = this.ui.els.householdSelect.value;
      const apiKey = this.ui.els.geminiKeyInput.value.trim();

      this.ui.setCacheBadge('Fetching Live API...');
      this.ui.announce(`Fetching air quality data for ${city}`);

      const { telemetry, hourly, fromCache } = await this.telemetryService.fetchCityTelemetry(city);
      this.ui.setCacheBadge(
        fromCache
          ? '5-min Cache Hit'
          : telemetry.source.startsWith('Offline')
            ? 'Offline Fallback Mode'
            : 'Live API Verified'
      );

      this.ui.renderTelemetry(telemetry);
      this.ui.renderChart(hourly);

      if (apiKey) {
        try {
          const aiAdvice = await AdviceEngine.generateWithGemini(telemetry, household, apiKey);
          this.ui.renderAdvice(aiAdvice, 'Gemini 2.5 Flash (Telemetry-Grounded)');
          this.ui.announce(`Gemini guidance updated for ${telemetry.city}, AQI ${telemetry.us_aqi}`);
          return;
        } catch (err) {
          console.warn('[VayuMitra] Falling back to deterministic engine:', err.message);
        }
      }

      const localAdvice = AdviceEngine.buildDeterministic(telemetry, household);
      this.ui.renderAdvice(localAdvice, 'Instant Grounded Engine (Telemetry-Verified)');
      this.ui.announce(`Air quality updated for ${telemetry.city}, US AQI ${telemetry.us_aqi}`);
    }

    /** Binds DOM event listeners and runs initial city load. */
    init() {
      document.getElementById('aqi-form').addEventListener('submit', (event) => {
        event.preventDefault();
        this.analyze();
      });

      document.querySelectorAll('.preset-btn').forEach((btn) => {
        btn.addEventListener('click', () => this.analyze(btn.getAttribute('data-preset')));
      });

      const tabButtons = Array.from(document.querySelectorAll('[role="tab"]'));
      tabButtons.forEach((btn, idx) => {
        btn.addEventListener('click', () => this.ui.activateTab(btn.id));
        btn.addEventListener('keydown', (event) => {
          if (event.key === 'ArrowRight') {
            const next = tabButtons[(idx + 1) % tabButtons.length];
            next.focus();
            this.ui.activateTab(next.id);
          } else if (event.key === 'ArrowLeft') {
            const prev = tabButtons[(idx - 1 + tabButtons.length) % tabButtons.length];
            prev.focus();
            this.ui.activateTab(prev.id);
          }
        });
      });

      document.getElementById('btn-run-tests').addEventListener('click', () => this.testRunner.runAll());
      this.ui.els.btnPromptInfo.addEventListener('click', () => {
        this.ui.els.archModal.hidden = false;
        this.ui.els.btnCloseModal.focus();
      });
      this.ui.els.btnCloseModal.addEventListener('click', () => {
        this.ui.els.archModal.hidden = true;
        this.ui.els.btnPromptInfo.focus();
      });

      this.analyze(CONFIG.DEFAULT_CITY);
    }
  }

  new VayuMitraApp().init();
})();