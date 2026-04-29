(() => {
  "use strict";

  const CONFIG = {
    DATA_URL: "./shipments.json",
    SEARCH_DELAY_MS: 520,
    MAX_RECENT_SEARCHES: 6,
    RECENT_STORAGE_KEY: "pulsechain_recent_searches"
  };

  const STATUS_LABELS = {
    in_transit: "In Transit",
    delayed: "Delayed",
    delivered: "Delivered"
  };

  // Centralized runtime state keeps rendering predictable and testable.
  const state = {
    shipments: [],
    recentSearches: [],
    selectedShipmentId: null
  };

  const elements = {
    clockLabel: document.getElementById("clockLabel"),
    searchForm: document.getElementById("searchForm"),
    searchInput: document.getElementById("searchInput"),
    searchButton: document.getElementById("searchButton"),
    searchLoader: document.getElementById("searchLoader"),
    recentSearches: document.getElementById("recentSearches"),
    clearRecent: document.getElementById("clearRecent"),
    shipmentOverview: document.getElementById("shipmentOverview"),
    timelineMeta: document.getElementById("timelineMeta"),
    timelineList: document.getElementById("timelineList"),
    timelineItemTemplate: document.getElementById("timelineItemTemplate")
  };

  const formatters = {
    datetime: new Intl.DateTimeFormat(undefined, {
      month: "short",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit"
    }),
    date: new Intl.DateTimeFormat(undefined, {
      month: "short",
      day: "2-digit",
      year: "numeric"
    }),
    clock: new Intl.DateTimeFormat(undefined, {
      weekday: "short",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit"
    })
  };

  const storage = {
    loadRecentSearches() {
      try {
        const raw = localStorage.getItem(CONFIG.RECENT_STORAGE_KEY);
        if (!raw) return [];

        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) return [];

        return parsed
          .map((value) => String(value).trim().toUpperCase())
          .filter(Boolean)
          .slice(0, CONFIG.MAX_RECENT_SEARCHES);
      } catch {
        return [];
      }
    },

    saveRecentSearches(searches) {
      try {
        localStorage.setItem(CONFIG.RECENT_STORAGE_KEY, JSON.stringify(searches));
      } catch {
        // Ignore quota/privacy mode failures and keep runtime state.
      }
    },

    clearRecentSearches() {
      try {
        localStorage.removeItem(CONFIG.RECENT_STORAGE_KEY);
      } catch {
        // Clear failure is non-blocking for app behavior.
      }
    }
  };

  const api = {
    async loadShipments() {
      const inlineData = Array.isArray(window.__SHIPMENTS_DATA__) ? window.__SHIPMENTS_DATA__ : null;

      try {
        const response = await fetch(CONFIG.DATA_URL, {
          cache: "no-store"
        });

        if (response.ok) {
          const data = await response.json();
          return normalizeShipments(data);
        }
      } catch {
        // Expected when running from file:// where fetch can be restricted.
      }

      if (inlineData) {
        return normalizeShipments(inlineData);
      }

      throw new Error("Shipment dataset failed to load from fetch and inline fallback.");
    }
  };

  const predictor = {
    predictDelay(shipment) {
      const HOUR_MS = 60 * 60 * 1000;
      const nowMs = Date.now();
      const events = shipment.events;
      const etaMs = Date.parse(shipment.eta);
      const safeEtaMs = Number.isNaN(etaMs) ? nowMs : etaMs;
      const rawLastEventMs = Date.parse(events[events.length - 1]?.timestamp || shipment.createdAt);
      const lastEventMs = Number.isNaN(rawLastEventMs) ? nowMs : rawLastEventMs;

      if (shipment.status === "delivered") {
        return {
          score: 1,
          level: "low",
          summary: "Completed",
          projectedEta: new Date(lastEventMs).toISOString()
        };
      }

      const gaps = events.slice(1).map((event, index) => {
        const prevMs = Date.parse(events[index].timestamp);
        return Date.parse(event.timestamp) - prevMs;
      });

      // Use historical scan cadence as a baseline for staleness risk.
      const averageGapMs = gaps.length
        ? gaps.reduce((acc, gapMs) => acc + gapMs, 0) / gaps.length
        : 12 * HOUR_MS;

      const staleDurationMs = Math.max(0, nowMs - lastEventMs);

      // Blend declared status with timeline freshness and ETA pressure.
      let score = shipment.status === "delayed" ? 35 : 10;

      if (staleDurationMs > averageGapMs * 1.2) score += 20;
      if (staleDurationMs > averageGapMs * 2) score += 22;
      if (safeEtaMs < nowMs) score += 26;
      if (safeEtaMs - nowMs < averageGapMs) score += 12;

      const normalizedScore = Math.max(0, Math.min(97, Math.round(score)));
      const forecastDelayHours = Math.max(0, Math.round((normalizedScore - 35) / 7));
      const projectedEta = new Date(safeEtaMs + forecastDelayHours * HOUR_MS).toISOString();

      if (normalizedScore >= 70) {
        return {
          score: normalizedScore,
          level: "high",
          summary: "Delay likely",
          projectedEta
        };
      }

      if (normalizedScore >= 40) {
        return {
          score: normalizedScore,
          level: "medium",
          summary: "Watch list",
          projectedEta
        };
      }

      return {
        score: normalizedScore,
        level: "low",
        summary: "On track",
        projectedEta
      };
    }
  };

  const renderer = {
    setSearchLoading(isLoading, message = "Looking up shipment...") {
      elements.searchLoader.classList.toggle("hidden", !isLoading);
      elements.searchButton.disabled = isLoading;
      if (elements.searchLoader.lastElementChild) {
        elements.searchLoader.lastElementChild.textContent = message;
      }
    },

    setSearchEnabled(enabled) {
      elements.searchInput.disabled = !enabled;
      elements.searchButton.disabled = !enabled;
    },

    updateClockLabel() {
      elements.clockLabel.textContent = `Local time | ${formatters.clock.format(new Date())}`;
    },

    renderRecentSearches() {
      if (!state.recentSearches.length) {
        elements.recentSearches.innerHTML = "<p class=\"muted\">No recent searches yet.</p>";
        return;
      }

      const chipsMarkup = state.recentSearches
        .map((search) => `<button class=\"chip\" type=\"button\" data-query=\"${escapeHtml(search)}\">${escapeHtml(search)}</button>`)
        .join("");

      elements.recentSearches.innerHTML = chipsMarkup;
    },

    renderOverviewEmpty(title, message) {
      elements.shipmentOverview.className = "overview empty-state";
      elements.shipmentOverview.innerHTML = `<h2>${escapeHtml(title)}</h2><p>${escapeHtml(message)}</p>`;
    },

    renderShipmentOverview(shipment) {
      const delayForecast = predictor.predictDelay(shipment);
      const riskClass = `risk-${delayForecast.level}`;

      elements.shipmentOverview.className = "overview";
      elements.shipmentOverview.innerHTML = `
        <div class="overview-top">
          <div>
            <p class="shipment-id">${escapeHtml(shipment.id)}</p>
            <p class="route">${escapeHtml(shipment.origin)} to ${escapeHtml(shipment.destination)}</p>
          </div>
          <span class="status-badge status-${escapeHtml(shipment.status)}">${escapeHtml(
            STATUS_LABELS[shipment.status] || shipment.status
          )}</span>
        </div>

        <div class="metrics">
          <div class="metric">
            <p class="metric-label">Estimated Arrival</p>
            <p class="metric-value">${formatters.date.format(new Date(shipment.eta))}</p>
          </div>
          <div class="metric">
            <p class="metric-label">Carrier / Mode</p>
            <p class="metric-value">${escapeHtml(shipment.carrier)} | ${escapeHtml(shipment.mode)}</p>
          </div>
          <div class="metric">
            <p class="metric-label">Delay Forecast</p>
            <p class="metric-value ${riskClass}">${escapeHtml(delayForecast.summary)} (${delayForecast.score}%)</p>
          </div>
        </div>

        <div class="metrics metrics-secondary">
          <div class="metric">
            <p class="metric-label">Projected ETA</p>
            <p class="metric-value">${formatters.datetime.format(new Date(delayForecast.projectedEta))}</p>
          </div>
          <div class="metric">
            <p class="metric-label">Customer</p>
            <p class="metric-value">${escapeHtml(shipment.customer)}</p>
          </div>
          <div class="metric">
            <p class="metric-label">First Scan</p>
            <p class="metric-value">${formatters.datetime.format(new Date(shipment.createdAt))}</p>
          </div>
        </div>
      `;
    },

    renderTimeline(events) {
      if (!events.length) {
        elements.timelineList.className = "timeline empty-state";
        elements.timelineList.innerHTML = "<li><p>No events available for this shipment.</p></li>";
        return;
      }

      elements.timelineList.className = "timeline";
      elements.timelineList.innerHTML = "";

      const fragment = document.createDocumentFragment();

      events
        .slice()
        .sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp))
        .forEach((event, index) => {
          const node = elements.timelineItemTemplate.content.cloneNode(true);
          const item = node.querySelector(".timeline-item");
          const title = node.querySelector(".event-title");
          const time = node.querySelector(".event-time");
          const location = node.querySelector(".event-location");

          if (item) {
            item.style.animationDelay = `${index * 42}ms`;
          }

          title.textContent = event.title;
          time.textContent = formatters.datetime.format(new Date(event.timestamp));
          location.textContent = event.location;

          fragment.appendChild(node);
        });

      elements.timelineList.appendChild(fragment);
    },

    renderTimelineMeta(shipment) {
      const lastEvent = shipment.events[shipment.events.length - 1];
      const countLabel = `${shipment.events.length} ${shipment.events.length === 1 ? "event" : "events"}`;
      const updateLabel = lastEvent ? `Last update ${formatRelativeTime(lastEvent.timestamp)}` : "No scan activity";
      elements.timelineMeta.textContent = `${countLabel} | ${updateLabel}`;
    }
  };

  const controller = {
    async init() {
      // Boot sequence: load data, render recents, then enable interactions.
      bindEventListeners();
      renderer.updateClockLabel();
      setInterval(renderer.updateClockLabel, 60 * 1000);

      state.recentSearches = storage.loadRecentSearches();
      renderer.renderRecentSearches();

      renderer.setSearchEnabled(false);
      renderer.setSearchLoading(true, "Loading shipment index...");

      try {
        state.shipments = await api.loadShipments();
      } catch (error) {
        renderer.renderOverviewEmpty(
          "Dataset unavailable",
          "Shipment data failed to load. Verify shipments-data.js is present, then refresh."
        );
        elements.timelineMeta.textContent = "Dataset unavailable";
        elements.timelineList.className = "timeline empty-state";
        elements.timelineList.innerHTML = "<li><p>Unable to load timeline data.</p></li>";
        console.error(error);
      } finally {
        renderer.setSearchEnabled(state.shipments.length > 0);
        renderer.setSearchLoading(false);
      }
    },

    async searchAndRender(rawQuery) {
      const query = String(rawQuery || "").trim();
      if (!query || !state.shipments.length) return;

      renderer.setSearchLoading(true);
      elements.timelineMeta.textContent = "Checking latest checkpoints...";
      await wait(CONFIG.SEARCH_DELAY_MS);

      const shipment = findShipment(query);
      if (!shipment) {
        renderer.renderOverviewEmpty("Shipment not found", `No results matched \"${query}\".`);
        elements.timelineMeta.textContent = "No timeline available";
        elements.timelineList.className = "timeline empty-state";
        elements.timelineList.innerHTML = "<li><p>Try an ID like SHP-1004 or a carrier name.</p></li>";
        renderer.setSearchLoading(false);
        return;
      }

      state.selectedShipmentId = shipment.id;
      this.persistRecentSearch(shipment.id);
      renderer.renderShipmentOverview(shipment);
      renderer.renderTimelineMeta(shipment);
      renderer.renderTimeline(shipment.events);
      renderer.setSearchLoading(false);
    },

    persistRecentSearch(searchValue) {
      const normalized = searchValue.toUpperCase();
      const nextSearches = [normalized, ...state.recentSearches.filter((value) => value !== normalized)].slice(
        0,
        CONFIG.MAX_RECENT_SEARCHES
      );

      state.recentSearches = nextSearches;
      storage.saveRecentSearches(nextSearches);
      renderer.renderRecentSearches();
    },

    clearRecents() {
      state.recentSearches = [];
      storage.clearRecentSearches();
      renderer.renderRecentSearches();
    }
  };

  function bindEventListeners() {
    elements.searchForm.addEventListener("submit", async (event) => {
      event.preventDefault();
      await controller.searchAndRender(elements.searchInput.value);
      elements.searchForm.reset();
    });

    elements.recentSearches.addEventListener("click", async (event) => {
      const target = event.target;
      if (!(target instanceof HTMLButtonElement)) return;

      const query = target.dataset.query;
      if (!query) return;

      elements.searchInput.value = query;
      await controller.searchAndRender(query);
    });

    elements.clearRecent.addEventListener("click", () => {
      controller.clearRecents();
    });
  }

  function normalizeShipments(rawShipments) {
    if (!Array.isArray(rawShipments)) return [];

    return rawShipments
      .filter((shipment) => shipment && shipment.id)
      .map((shipment) => ({
        id: String(shipment.id).toUpperCase(),
        customer: shipment.customer || "Unknown customer",
        carrier: shipment.carrier || "Unknown carrier",
        mode: shipment.mode || "N/A",
        origin: shipment.origin || "Unknown origin",
        destination: shipment.destination || "Unknown destination",
        eta: shipment.eta,
        createdAt: shipment.createdAt,
        status: normalizeStatus(shipment.status),
        events: Array.isArray(shipment.events)
          ? shipment.events
              .filter((event) => event && event.timestamp)
              .map((event) => ({
                title: event.title || "Checkpoint update",
                location: event.location || "Location unavailable",
                timestamp: event.timestamp
              }))
              .sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp))
          : []
      }));
  }

  function normalizeStatus(status) {
    const normalized = String(status || "").trim().toLowerCase();
    if (normalized in STATUS_LABELS) return normalized;
    return "in_transit";
  }

  function findShipment(query) {
    const normalizedQuery = query.trim().toLowerCase();

    const exactId = state.shipments.find((shipment) => shipment.id.toLowerCase() === normalizedQuery);
    if (exactId) return exactId;

    return state.shipments.find((shipment) => {
      const searchIndex = [shipment.id, shipment.carrier, shipment.origin, shipment.destination]
        .join(" ")
        .toLowerCase();
      return searchIndex.includes(normalizedQuery);
    });
  }

  function formatRelativeTime(dateInput) {
    const timestamp = Date.parse(dateInput);
    if (Number.isNaN(timestamp)) return "unknown";

    const diffMs = Date.now() - timestamp;
    const absMinutes = Math.round(Math.abs(diffMs) / 60000);

    if (absMinutes < 60) {
      return diffMs >= 0 ? `${absMinutes}m ago` : `in ${absMinutes}m`;
    }

    const absHours = Math.round(absMinutes / 60);
    if (absHours < 48) {
      return diffMs >= 0 ? `${absHours}h ago` : `in ${absHours}h`;
    }

    const absDays = Math.round(absHours / 24);
    return diffMs >= 0 ? `${absDays}d ago` : `in ${absDays}d`;
  }

  function wait(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function escapeHtml(value) {
    return String(value)
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#39;");
  }

  controller.init();
})();
