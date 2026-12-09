const { TikTokLiveConnection } = require('tiktok-live-connector');

const CLEAN_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Accept': 'application/json, text/plain, */*',
  'Accept-Language': 'pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7',
  'Referer': 'https://www.tiktok.com/'
};

/**
 * Normalizes username from strings like '@usuario', 'usuario', 'https://www.tiktok.com/@usuario/live'
 */
function normalizeUsername(input) {
  if (!input) return '';
  let str = input.trim();
  const urlMatch = str.match(/tiktok\.com\/@([^/?#]+)/i);
  if (urlMatch) return urlMatch[1];
  if (str.startsWith('@')) str = str.substring(1);
  return str.split('/')[0].split('?')[0].trim();
}

/**
 * Parses stream URLs from TikTok live_core_sdk_data / streamData pull_data structure
 */
function parseSdkStreamData(streamDataObj) {
  if (!streamDataObj) return null;
  try {
    let raw = streamDataObj;
    if (raw.pull_data?.stream_data) {
      raw = typeof raw.pull_data.stream_data === 'string'
        ? JSON.parse(raw.pull_data.stream_data)
        : raw.pull_data.stream_data;
    }

    const data = raw?.data || {};
    const flvMap = {};
    let hlsMaster = '';

    const qualityOrder = [
      { key: 'origin', label: 'ORIGION' },
      { key: 'uhd', label: 'FULL_HD1' },
      { key: 'hd', label: 'HD1' },
      { key: 'sd', label: 'SD2' },
      { key: 'ld', label: 'SD1' }
    ];

    for (const q of qualityOrder) {
      const qData = data[q.key]?.main;
      if (qData) {
        if (qData.flv && qData.flv.length > 10) flvMap[q.label] = qData.flv;
        if (!hlsMaster && qData.hls && qData.hls.length > 10) hlsMaster = qData.hls;
      }
    }

    for (const [k, val] of Object.entries(data)) {
      if (k === 'ao') continue;
      const m = val?.main;
      if (m) {
        if (m.flv && !Object.values(flvMap).includes(m.flv)) {
          flvMap[k.toUpperCase()] = m.flv;
        }
        if (!hlsMaster && m.hls) hlsMaster = m.hls;
      }
    }

    if (Object.keys(flvMap).length === 0 && !hlsMaster) return null;
    return { flvMap, hlsMaster };
  } catch {
    return null;
  }
}

/**
 * Build quality options array for the UI dropdown
 */
function buildQualities(flvMap, hlsMaster) {
  const qualityLabels = {
    ORIGION: 'Original / Fonte',
    FULL_HD1: '1080p (Full HD)',
    HD1: '720p (HD)',
    SD2: '540p (SD)',
    SD1: '360p (Baixa)'
  };

  const qualities = [];

  for (const [key, url] of Object.entries(flvMap)) {
    if (url) {
      qualities.push({
        format: 'flv',
        quality: key,
        label: `FLV - ${qualityLabels[key] || key}`,
        url
      });
    }
  }

  if (hlsMaster) {
    qualities.push({
      format: 'hls',
      quality: 'auto',
      label: 'HLS (Auto)',
      url: hlsMaster
    });
  }

  return qualities;
}

/**
 * Helper to fetch JSON with timeout
 */
async function fetchJson(url, timeoutMs = 12000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: CLEAN_HEADERS,
      signal: controller.signal
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Main: Resolves room info and stream URLs for a TikTok user without login.
 */
async function getLiveStreamData(username) {
  const cleanUser = normalizeUsername(username);
  if (!cleanUser) throw new Error('Nome de usuário inválido.');

  console.log(`[resolver] Buscando dados de @${cleanUser}...`);

  // ── Method 1: Direct clean HTTPS fetch to api-live/user/room/ ──
  try {
    const apiUrl = `https://www.tiktok.com/api-live/user/room/?aid=1988&uniqueId=${encodeURIComponent(cleanUser)}&sourceType=54`;
    const apiRes = await fetchJson(apiUrl);

    if (apiRes?.data?.user || apiRes?.data?.liveRoom) {
      const user = apiRes.data.user || {};
      const liveRoom = apiRes.data.liveRoom || {};
      const roomId = user.roomId ? String(user.roomId) : '';
      let isLive = liveRoom.status === 2;

      if (!roomId) {
        return {
          username: cleanUser,
          isLive: false,
          status: 'offline',
          roomId: '',
          title: liveRoom.title || '',
          owner: {
            id: user.id || '',
            nickname: user.nickname || cleanUser,
            displayId: user.uniqueId || cleanUser,
            avatar: user.avatarThumb?.url_list?.[0] || ''
          },
          stats: { viewerCount: 0, likeCount: 0 },
          streams: { hlsMaster: '', flvMap: {}, qualities: [], bestFlv: '', bestHls: '' }
        };
      }

      let flvMap = {};
      let hlsMaster = '';
      let roomData = {};

      if (isLive) {
        const fastStreams = parseSdkStreamData(liveRoom.streamData);
        if (fastStreams) {
          flvMap = fastStreams.flvMap;
          hlsMaster = fastStreams.hlsMaster;
        }
      }

      // If live and missing streams (or need richer room info), fetch webcast room/info
      if (isLive && Object.keys(flvMap).length === 0 && !hlsMaster) {
        try {
          const roomJson = await fetchJson(`https://webcast.tiktok.com/webcast/room/info/?aid=1988&room_id=${encodeURIComponent(roomId)}`);
          roomData = roomJson?.data || {};
          if (roomData.status === 2) isLive = true;
          const su = roomData.stream_url || {};
          const sdkParsed = parseSdkStreamData(su.live_core_sdk_data);
          if (sdkParsed) {
            flvMap = { ...sdkParsed.flvMap };
            hlsMaster = sdkParsed.hlsMaster || '';
          }
          if (su.flv_pull_url) {
            for (const [k, v] of Object.entries(su.flv_pull_url)) {
              if (v && !flvMap[k]) flvMap[k] = v;
            }
          }
          if (!hlsMaster) {
            hlsMaster = su.hls_pull_url || su.hls_pull_url_map?.FULL_HD1 || su.hls_pull_url_map?.HD1 || '';
          }
        } catch (e) {
          console.warn(`[resolver] webcast room/info falhou: ${e.message}`);
        }
      }

      const avatar = user.avatarThumb?.url_list?.[0]
        || roomData.owner?.avatar_thumb?.url_list?.[0]
        || liveRoom.coverUrl
        || '';

      const result = {
        username: cleanUser,
        isLive,
        status: isLive ? 'live' : 'offline',
        roomId,
        title: liveRoom.title || roomData.title || 'Live no TikTok',
        owner: {
          id: user.id || roomData.owner?.id_str || roomId,
          nickname: user.nickname || roomData.owner?.nickname || cleanUser,
          displayId: user.uniqueId || roomData.owner?.display_id || cleanUser,
          avatar
        },
        stats: {
          viewerCount: liveRoom.liveRoomStats?.userCount || roomData.user_count || 0,
          likeCount: roomData.like_count || 0
        },
        streams: {
          hlsMaster,
          flvMap,
          qualities: buildQualities(flvMap, hlsMaster),
          bestFlv: flvMap.HD1 || flvMap.FULL_HD1 || flvMap.ORIGION || Object.values(flvMap)[0] || '',
          bestHls: hlsMaster
        }
      };

      console.log(`[resolver] ✅ @${cleanUser} via HTTPS api-live | Live=${isLive} | FLV=${!!result.streams.bestFlv} | HLS=${!!hlsMaster}`);
      return result;
    }
  } catch (err) {
    console.warn(`[resolver] HTTPS api-live falhou para @${cleanUser}: ${err.message}`);
  }

  // ── Method 2: tiktok-live-connector fetchRoomInfo() fallback ──
  try {
    const conn = new TikTokLiveConnection(cleanUser, {});
    const info = await conn.fetchRoomInfo();
    const roomData = info?.data || info;

    if (roomData && (roomData.id_str || roomData.id || roomData.status !== undefined)) {
      const roomId = String(roomData.id_str || roomData.id || '');
      const isLive = roomData.status === 2;

      let flvMap = {};
      let hlsMaster = '';

      if (isLive && roomData.stream_url) {
        const su = roomData.stream_url;
        const sdkParsed = parseSdkStreamData(su.live_core_sdk_data);
        if (sdkParsed) {
          flvMap = { ...sdkParsed.flvMap };
          hlsMaster = sdkParsed.hlsMaster || '';
        }
        if (su.flv_pull_url && typeof su.flv_pull_url === 'object') {
          for (const [k, v] of Object.entries(su.flv_pull_url)) {
            if (v && !flvMap[k]) flvMap[k] = v;
          }
        }
        if (!hlsMaster) {
          hlsMaster = su.hls_pull_url
            || su.hls_pull_url_map?.FULL_HD1
            || su.hls_pull_url_map?.HD1
            || Object.values(su.hls_pull_url_map || {})[0]
            || '';
        }
      }

      const owner = roomData.owner || {};
      const avatar = owner.avatar_thumb?.url_list?.[0]
        || owner.avatar_medium?.url_list?.[0]
        || roomData.cover?.url_list?.[0]
        || '';

      const result = {
        username: cleanUser,
        isLive,
        status: isLive ? 'live' : 'offline',
        roomId,
        title: roomData.title || 'Live no TikTok',
        owner: {
          id: owner.id_str || String(owner.id || roomId),
          nickname: owner.nickname || cleanUser,
          displayId: owner.display_id || cleanUser,
          avatar
        },
        stats: {
          viewerCount: roomData.user_count || 0,
          likeCount: roomData.like_count || 0
        },
        streams: {
          hlsMaster,
          flvMap,
          qualities: buildQualities(flvMap, hlsMaster),
          bestFlv: flvMap.HD1 || flvMap.FULL_HD1 || flvMap.ORIGION || Object.values(flvMap)[0] || '',
          bestHls: hlsMaster
        }
      };

      console.log(`[resolver] ✅ @${cleanUser} via fetchRoomInfo | Live=${isLive} | FLV=${!!result.streams.bestFlv} | HLS=${!!hlsMaster}`);
      return result;
    }
  } catch (err) {
    console.warn(`[resolver] fetchRoomInfo falhou para @${cleanUser}: ${err.message}`);
    const msg = (err.message || '').toLowerCase();
    if (msg.includes('offline') || msg.includes('not live') || msg.includes('room id') || msg.includes('roomid')) {
      return {
        username: cleanUser,
        isLive: false,
        status: 'offline',
        roomId: '',
        title: '',
        owner: { id: '', nickname: cleanUser, displayId: cleanUser, avatar: '' },
        stats: { viewerCount: 0, likeCount: 0 },
        streams: { hlsMaster: '', flvMap: {}, qualities: [], bestFlv: '', bestHls: '' }
      };
    }
  }

  throw new Error(`Não foi possível consultar @${cleanUser}. Verifique o @usuário ou tente novamente em instantes.`);
}

module.exports = { normalizeUsername, getLiveStreamData };
