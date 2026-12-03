/* zhGeoSearch — De Lijn 中文地名模糊匹配（ES5，无依赖）
 * 数据：把 data/zh-geo.json 的对象赋给 window.ZH_GEO_DATA / globalThis.ZH_GEO_DATA
 * 接口：zhGeoSearch(query, limit) → [{z,n,f,t,a,o,s,w,score,m}]
 *       limit 默认 8，最多 8；query 为空或未加载数据时返回 []
 *       也可先调用 zhGeoInit(data) 注入数据
 */
(function (root) {
  var ZH_SUFFIX = ['中央车站', '中央站', '火车站', '地铁站', '轻轨站', '电车站', '车站', '总站', '站'];
  var LAT_PREFIX = ['station', 'garede', 'gare', 'halte', 'stop', 'bahnhof'];
  var LAT_SUFFIX = ['railwaystation', 'trainstation', 'station', 'gare', 'halte', 'bahnhof', 'hbf'];
  var STOP_WORDS = ['station', 'gare', 'halte', 'stop', 'bahnhof', 'hbf', 'railwaystation', 'trainstation', 'perron'];
  var TYPES = { city: 0, place: 1, station: 2 };

  var DATA = root.ZH_GEO_DATA || null;
  var IDX = null;

  function foldAccents(s) {
    var map = { a: 'àáâãäå', e: 'èéêë', i: 'ìíîï', o: 'òóôõöø', u: 'ùúûü', y: 'ýÿ', c: 'ç', n: 'ñ' };
    var out = s;
    for (var k in map) {
      if (map.hasOwnProperty(k)) {
        out = out.replace(new RegExp('[' + map[k] + ']', 'g'), k);
      }
    }
    return out.replace(/ß/g, 'ss').replace(/æ/g, 'ae').replace(/œ/g, 'oe');
  }

  function norm(s) {
    if (s === null || s === undefined) return '';
    var t = String(s);
    if (t.normalize) {
      try { t = t.normalize('NFKD').replace(/[\u0300-\u036f]/g, ''); } catch (e) {}
    }
    t = foldAccents(t);
    t = t.replace(/[\uFF01-\uFF5E]/g, function (c) {
      return String.fromCharCode(c.charCodeAt(0) - 0xFEE0);
    });
    t = t.replace(/\u3000/g, ' ');
    t = t.toLowerCase();
    return t.replace(/[^a-z0-9\u4e00-\u9fff]+/g, '');
  }

  function stripZh(s) {
    var t = s.replace(/[（(][^）)]*[）)]/g, '');
    var changed = true, i;
    while (changed) {
      changed = false;
      for (i = 0; i < ZH_SUFFIX.length; i++) {
        var suf = ZH_SUFFIX[i];
        if (t.length > suf.length && t.slice(-suf.length) === suf) {
          t = t.slice(0, -suf.length);
          changed = true;
          break;
        }
      }
    }
    return t;
  }

  function stripLatin(s) {
    var t = s.replace(/perron[0-9]+/g, ''), i;
    for (i = 0; i < LAT_PREFIX.length; i++) {
      var pre = LAT_PREFIX[i];
      if (t.length > pre.length + 2 && t.indexOf(pre) === 0) { t = t.slice(pre.length); break; }
    }
    for (i = 0; i < LAT_SUFFIX.length; i++) {
      var suf = LAT_SUFFIX[i];
      if (t.length > suf.length + 2 && t.slice(-suf.length) === suf) { t = t.slice(0, -suf.length); break; }
    }
    return t;
  }

  function isStopWord(s) {
    for (var i = 0; i < STOP_WORDS.length; i++) {
      if (s === STOP_WORDS[i]) return true;
    }
    return false;
  }

  function editDistance(a, b, max) {
    if (a === b) return 0;
    if (Math.abs(a.length - b.length) > max) return max + 1;
    var prev = [], cur = [], i, j;
    for (j = 0; j <= b.length; j++) prev[j] = j;
    for (i = 1; i <= a.length; i++) {
      cur[0] = i;
      var rowMin = i;
      var ca = a.charCodeAt(i - 1);
      for (j = 1; j <= b.length; j++) {
        var cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
        var val = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
        cur[j] = val;
        if (val < rowMin) rowMin = val;
      }
      if (rowMin > max) return max + 1;
      var tmp = prev;
      prev = cur;
      cur = tmp;
    }
    return prev[b.length];
  }

  function ensureIndex() {
    if (IDX !== null) return;
    var entries = (DATA && DATA.entries) || [];
    IDX = { entries: entries, buckets: {} };
    for (var i = 0; i < entries.length; i++) {
      var e = entries[i];
      var list = e.l || [];
      for (var j = 0; j < list.length; j++) {
        var a = list[j];
        if (!a || a.length < 2) continue;
        var k = a.charAt(0);
        if (!IDX.buckets[k]) IDX.buckets[k] = [];
        IDX.buckets[k].push({ i: i, a: a });
      }
    }
  }

  function typeBonus(t, intent) {
    if (t === 'city') return 20;
    if (t === 'place') return 8;
    return intent ? 30 : 4;
  }

  function scoreAlias(part, alias) {
    if (alias === part) return 1000;
    if (alias.indexOf(part) === 0) return 800 + (part.length > 12 ? 12 : part.length);
    if (part.length < 3) return 0;
    var max = part.length <= 4 ? 1 : 2;
    var d = editDistance(part, alias, max);
    if (d <= max) return d === 1 ? 620 : 420;
    return 0;
  }

  function collect(part, kind, best) {
    if (!part) return;
    if (kind === 'lat' && part.length < 2) return;
    var bucket = IDX.buckets[part.charAt(0)];
    if (!bucket) return;
    for (var i = 0; i < bucket.length; i++) {
      var item = bucket[i];
      var s = scoreAlias(part, item.a);
      if (!s) continue;
      var rec = best[item.i];
      if (!rec) rec = best[item.i] = { zh: 0, lat: 0, az: '', al: '' };
      if (kind === 'zh') {
        if (s > rec.zh) { rec.zh = s; rec.az = item.a; }
      } else {
        if (s > rec.lat) { rec.lat = s; rec.al = item.a; }
      }
    }
  }

  function zhGeoSearch(query, limit) {
    ensureIndex();
    if (!DATA || !IDX || !query) return [];
    var q = norm(String(query));
    if (!q) return [];

    var zhRuns = q.match(/[\u4e00-\u9fff]+/g) || [];
    var latRuns = q.match(/[a-z0-9]+/g) || [];
    var zhPart = stripZh(zhRuns.join(''));
    var latPart = latRuns.join('');
    latPart = stripLatin(latPart);
    if (isStopWord(latPart) || latPart.length < 2) latPart = '';
    if (zhPart.length < 1) zhPart = '';
    if (!zhPart && !latPart) return [];

    var intent = /车站|火车站|地铁站|轻轨站|电车站|总站|站|station|gare|halte|bahnhof/.test(q);

    var best = {};
    if (zhPart) collect(zhPart, 'zh', best);
    if (latPart) collect(latPart, 'lat', best);

    var out = [];
    for (var key in best) {
      if (!best.hasOwnProperty(key)) continue;
      var rec = best[key];
      var e = IDX.entries[key];
      if (!e) continue;
      var score, alias;
      if (rec.zh && rec.lat) {
        score = (rec.zh > rec.lat ? rec.zh : rec.lat)
          + (rec.zh < rec.lat ? rec.zh : rec.lat) * 0.3;
        alias = rec.zh >= rec.lat ? rec.az : rec.al;
      } else if (rec.zh) {
        score = rec.zh;
        alias = rec.az;
      } else {
        score = rec.lat;
        alias = rec.al;
      }
      score += typeBonus(e.t, intent);
      out.push({
        z: e.z, n: e.n, f: e.f, t: e.t, a: e.a, o: e.o, s: e.s, w: e.w,
        score: Math.round(score * 10) / 10, m: alias
      });
    }

    out.sort(function (x, y) {
      if (y.score !== x.score) return y.score - x.score;
      var tx = TYPES[x.t] === undefined ? 9 : TYPES[x.t];
      var ty = TYPES[y.t] === undefined ? 9 : TYPES[y.t];
      if (tx !== ty) return tx - ty;
      if (x.z.length !== y.z.length) return x.z.length - y.z.length;
      return x.z < y.z ? -1 : 1;
    });

    var max = limit === undefined || limit === null ? 8 : Number(limit);
    if (!isFinite(max) || max < 1) return [];
    if (max > 8) max = 8;
    return out.slice(0, max);
  }

  root.zhGeoSearch = zhGeoSearch;
  root.zhGeoInit = function (data) { DATA = data; IDX = null; root.ZH_GEO_DATA = data; };
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this));
