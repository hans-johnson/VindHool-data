'use strict';
/**
 * De Lijn GTFS-Realtime (TripUpdates) 读取层。
 *
 * 实测结论（2026-11-04）：
 *   - 接口: https://api-management-discovery-production.azure-api.net/api/gtfs/feed/delijn/rt/trip-update
 *   - 匿名可访问，返回 application/json（GTFS-RT 2.0 的 JSON 变体，不是 protobuf）
 *   - 响应头带 Access-Control-Allow-Origin: *，浏览器可直接请求
 *   - 一次响应即包含全网车辆 → 一次请求即可覆盖所有查询，按需做短时缓存
 *   - 字段: entity[].tripUpdate.{stopTimeUpdate[], trip.tripId, vehicle.id}
 *     tripId 形如 gt:delijn:1013_75_333_...，首段 1013 = 内部 lineId（不是公开线路号）
 *     stopId 形如 gs:delijn:108574，数字部分 = De Lijn 的 haltnummer
 *   - 无 routeId、无车牌、无坐标
 */
const fs = require('fs');
const path = require('path');
const { getText } = require('./http');

const ROOT = path.join(__dirname, '..');
const CACHE_FILE = path.join(ROOT, 'data', 'rt-cache.json');
const FEED_URL = 'https://api-management-discovery-production.azure-api.net/api/gtfs/feed/delijn/rt/trip-update';
const DEFAULT_TTL = 45; // 秒；用户可 --ttl 覆盖

function i64(v) {
  if (typeof v === 'number') return v;
  if (v && typeof v === 'object' && typeof v.low === 'number') return v.low;
  return null;
}

/**
 * 拉取 feed：优先使用短时缓存（默认 45 秒），避免连续查询重复打接口。
 * 限额背景：Belgian Mobility 门户匿名 100 次/日、10 次/分。
 */
async function fetchFeed(opts = {}) {
  const ttl = opts.ttl != null ? opts.ttl : DEFAULT_TTL;
  const force = !!opts.force;
  if (!force && fs.existsSync(CACHE_FILE)) {
    try {
      const c = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
      const age = (Date.now() - Date.parse(c.fetchedAt)) / 1000;
      if (age >= 0 && age < ttl) return { feed: c.feed, fetchedAt: c.fetchedAt, cached: true, age };
    } catch { /* 缓存损坏则重新拉取 */ }
  }
  const r = await getText(FEED_URL, { timeout: 240000, accept: 'application/json' });
  if (r.status !== 200) throw new Error(`feed HTTP ${r.status}`);
  const feed = JSON.parse(r.text);
  const fetchedAt = new Date().toISOString();
  fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
  fs.writeFileSync(CACHE_FILE, JSON.stringify({ fetchedAt, feed }));
  return { feed, fetchedAt, cached: false, age: 0 };
}

/** 把 feed 规范化成便于查询的行程数组 */
function normalize(feed) {
  const trips = [];
  for (const e of feed.entity || []) {
    const tu = e.tripUpdate;
    if (!tu || !tu.trip) continue;
    const m = /^gt:delijn:([0-9]+)_/.exec(tu.trip.tripId || '');
    const stops = [];
    for (const s of tu.stopTimeUpdate || []) {
      if (!s.stopId) continue;
      const id = String(s.stopId).replace(/^gs:delijn:/, '');
      const time = i64(s.arrival && s.arrival.time) || i64(s.departure && s.departure.time);
      const delay = (s.arrival && s.arrival.delay) || (s.departure && s.departure.delay) || 0;
      const skipped = s.scheduleRelationship === 2;
      stops.push({ id, time, delay, skipped, seq: s.stopSequence || 0 });
    }
    if (!stops.length) continue;
    trips.push({
      lineId: m ? m[1] : '',
      vehicleId: (tu.vehicle && tu.vehicle.id) || '',
      tripId: tu.trip.tripId,
      startDate: tu.trip.startDate || '',
      stops,
    });
  }
  return trips;
}

function fmtTime(epoch) {
  if (!epoch) return '—';
  const d = new Date(epoch * 1000);
  const tz = d.toLocaleString('nl-BE', { timeZone: 'Europe/Brussels', hour12: false, hour: '2-digit', minute: '2-digit' });
  return tz;
}

function fmtDelay(sec) {
  if (!sec) return '0′';
  const m = Math.round(sec / 60);
  return (m > 0 ? '+' : '') + m + '′';
}

/**
 * 某站点即将到站的车。
 * @param {Array} trips normalize() 的结果
 * @param {string} stopId 6 位 haltnummer
 * @param {number} now epoch 秒
 */
function arrivalsAtStop(trips, stopId, now = Math.floor(Date.now() / 1000), windowMin = 60) {
  const rows = [];
  for (const t of trips) {
    const idx = t.stops.findIndex((s) => s.id === stopId && !s.skipped);
    if (idx < 0) continue;
    const s = t.stops[idx];
    if (!s.time || s.time < now - 90 || s.time > now + windowMin * 60) continue;
    const last = t.stops.filter((x) => !x.skipped).slice(-1)[0];
    rows.push({
      time: s.time,
      lineId: t.lineId,
      vehicleId: t.vehicleId,
      delay: s.delay || 0,
      terminusStopId: last ? last.id : '',
      seq: s.seq,
    });
  }
  rows.sort((a, b) => a.time - b.time);
  return rows;
}

/** 某条线路正在运行的车辆 */
function vehiclesOnLine(trips, lineId, now = Math.floor(Date.now() / 1000)) {
  const out = [];
  for (const t of trips) {
    if (t.lineId !== lineId) continue;
    const usable = t.stops.filter((s) => !s.skipped);
    if (!usable.length) continue;
    const first = usable[0];
    const nxt = usable.find((s) => s.time && s.time >= now - 60) || usable[usable.length - 1];
    const last = usable[usable.length - 1];
    // 已经跑完全程的班次不再列出
    if (first.time && last.time && last.time < now - 120) continue;
    out.push({
      vehicleId: t.vehicleId,
      startTime: first.time || 0,
      startStopId: first.id,
      nextStopId: nxt.id,
      nextTime: nxt.time || 0,
      delay: nxt.delay || 0,
      terminusStopId: last.id,
    });
  }
  out.sort((a, b) => a.startTime - b.startTime);
  return out;
}

module.exports = { fetchFeed, normalize, arrivalsAtStop, vehiclesOnLine, fmtTime, fmtDelay, FEED_URL, CACHE_FILE };
