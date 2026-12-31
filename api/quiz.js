import { getCache } from '@vercel/functions';

const ROOM_TTL = 7200; // 2 hours
const memFallback = new Map();

function getStore() {
  try {
    const cache = getCache({ namespace: 'aladdin_quiz_v1' });
    return {
      async get(key) {
        try {
          const v = await cache.get(key);
          if (v !== null && v !== undefined) return v;
        } catch (err) {
          console.error('cache.get error:', err);
        }
        return memFallback.get(key) ?? null;
      },
      async set(key, val, ttl = ROOM_TTL) {
        memFallback.set(key, val);
        try {
          await cache.set(key, val, { ttl });
        } catch (err) {
          console.error('cache.set error:', err);
        }
      },
    };
  } catch (err) {
    console.error('getCache init fallback:', err);
    return {
      async get(key) {
        return memFallback.get(key) ?? null;
      },
      async set(key, val) {
        memFallback.set(key, val);
      },
    };
  }
}

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Cache-Control': 'no-store, no-cache, must-revalidate',
};

function jsonResp(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS_HEADERS },
  });
}

function randomPin() {
  return String(Math.floor(100000 + Math.random() * 900000));
}

function randomId(prefix) {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

async function loadPlayers(store, pin) {
  const roster = (await store.get(`r:${pin}:roster`)) || [];
  if (!Array.isArray(roster) || roster.length === 0) return [];
  const list = await Promise.all(roster.map((pid) => store.get(`r:${pin}:p:${pid}`)));
  return list.filter(Boolean);
}

function buildPublicState(meta, players, isHost, playerId) {
  const qIdx = meta.currentIndex ?? -1;
  const totalQuestions = Array.isArray(meta.questions) ? meta.questions.length : 0;
  const rawQ = qIdx >= 0 && qIdx < totalQuestions ? meta.questions[qIdx] : null;
  const showAnswer = isHost || meta.status === 'reveal' || meta.status === 'finished';

  let currentQuestion = null;
  if (rawQ) {
    currentQuestion = {
      index: qIdx,
      text: rawQ.text,
      options: rawQ.options,
      category: rawQ.category || '',
      timeLimit: rawQ.timeLimit || 20,
      ...(showAnswer ? { correctIndex: rawQ.correctIndex, explanation: rawQ.explanation || '' } : {}),
    };
  }

  const answerCounts = [0, 0, 0, 0];
  let answeredCount = 0;
  for (const p of players) {
    const ans = p.answers && p.answers[qIdx];
    if (ans) {
      answeredCount++;
      if (ans.choice >= 0 && ans.choice < 4) answerCounts[ans.choice]++;
    }
  }

  const leaderboard = [...players]
    .sort((a, b) => (b.score || 0) - (a.score || 0) || (b.correctCount || 0) - (a.correctCount || 0))
    .map((p, idx) => ({
      rank: idx + 1,
      id: p.id,
      name: p.name,
      okulNo: p.okulNo || '',
      score: p.score || 0,
      streak: p.streak || 0,
      correctCount: p.correctCount || 0,
      lastPoints: p.answers && p.answers[qIdx] ? p.answers[qIdx].points : 0,
      answeredCurrent: Boolean(p.answers && p.answers[qIdx]),
    }));

  const meRaw = playerId ? players.find((p) => p.id === playerId) : null;
  const meRank = playerId ? leaderboard.find((p) => p.id === playerId)?.rank ?? null : null;
  const me = meRaw
    ? {
        id: meRaw.id,
        name: meRaw.name,
        score: meRaw.score || 0,
        streak: meRaw.streak || 0,
        correctCount: meRaw.correctCount || 0,
        rank: meRank,
        currentAnswer: meRaw.answers && meRaw.answers[qIdx] ? meRaw.answers[qIdx] : null,
      }
    : null;

  return {
    ok: true,
    serverNow: Date.now(),
    pin: meta.pin,
    title: meta.title || 'Aladdin Bilgi Yarışması',
    shufflePerStudent: Boolean(meta.shufflePerStudent),
    status: meta.status,
    currentIndex: qIdx,
    totalQuestions,
    questionStartedAt: meta.questionStartedAt || 0,
    currentQuestion,
    playerCount: players.length,
    answeredCount,
    answerCounts: showAnswer ? answerCounts : undefined,
    leaderboard: isHost || meta.status === 'reveal' || meta.status === 'finished' ? leaderboard : leaderboard.slice(0, 5),
    allPlayers: isHost ? leaderboard : undefined,
    me,
  };
}

export async function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

export async function GET(request) {
  try {
    const url = new URL(request.url);
    const pin = (url.searchParams.get('pin') || '').replace(/\D/g, '');
    const hostToken = url.searchParams.get('hostToken') || '';
    const playerId = url.searchParams.get('playerId') || '';

    if (!pin) return jsonResp({ ok: false, error: 'PIN kodu gerekli.' }, 400);

    const store = getStore();
    const meta = await store.get(`r:${pin}:meta`);
    if (!meta) return jsonResp({ ok: false, error: 'Bu PIN koduna ait aktif bir yarışma bulunamadı.' }, 404);

    const players = await loadPlayers(store, pin);
    const isHost = Boolean(hostToken && hostToken === meta.hostToken);
    return jsonResp(buildPublicState(meta, players, isHost, playerId));
  } catch (err) {
    console.error('GET /api/quiz error:', err);
    return jsonResp({ ok: false, error: 'Sunucu hatası.' }, 500);
  }
}

export async function POST(request) {
  try {
    const body = await request.json().catch(() => null);
    if (!body || !body.action) {
      return jsonResp({ ok: false, error: 'Geçersiz istek.' }, 400);
    }

    const store = getStore();
    const { action } = body;

    if (action === 'create') {
      const questions = Array.isArray(body.questions) ? body.questions : [];
      if (questions.length === 0) {
        return jsonResp({ ok: false, error: 'En az 1 soru gerekli.' }, 400);
      }
      const cleanQuestions = questions.slice(0, 50).map((q) => ({
        text: String(q.text || '').trim().slice(0, 400),
        options: (Array.isArray(q.options) ? q.options : ['', '', '', '']).slice(0, 4).map((o) => String(o || '').trim().slice(0, 180)),
        correctIndex: Math.min(3, Math.max(0, Number(q.correctIndex) || 0)),
        timeLimit: Math.min(60, Math.max(10, Number(q.timeLimit) || 20)),
        category: String(q.category || '').trim().slice(0, 60),
        explanation: String(q.explanation || '').trim().slice(0, 400),
      }));

      let pin = randomPin();
      for (let i = 0; i < 5; i++) {
        const existing = await store.get(`r:${pin}:meta`);
        if (!existing) break;
        pin = randomPin();
      }
      const hostToken = randomId('host');
      const meta = {
        pin,
        hostToken,
        title: String(body.title || 'Aladdin Bilgi Yarışması').trim().slice(0, 100),
        shufflePerStudent: body.shufflePerStudent !== false,
        status: 'lobby',
        currentIndex: -1,
        questionStartedAt: 0,
        questions: cleanQuestions,
        createdAt: Date.now(),
      };
      await store.set(`r:${pin}:meta`, meta);
      await store.set(`r:${pin}:roster`, []);
      return jsonResp({ ok: true, pin, hostToken, state: buildPublicState(meta, [], true, '') });
    }

    const pin = String(body.pin || '').replace(/\D/g, '');
    if (!pin) return jsonResp({ ok: false, error: 'PIN kodu gerekli.' }, 400);

    const meta = await store.get(`r:${pin}:meta`);
    if (!meta) return jsonResp({ ok: false, error: 'Bu PIN koduna ait aktif bir yarışma bulunamadı.' }, 404);

    if (action === 'join') {
      const name = String(body.name || '').trim().slice(0, 40);
      const okulNo = String(body.okulNo || '').trim().slice(0, 12);
      if (!name) return jsonResp({ ok: false, error: 'Adınızı yazmalısınız.' }, 400);
      if (meta.status === 'finished') {
        return jsonResp({ ok: false, error: 'Bu yarışma sona ermiş.' }, 400);
      }

      const playerId = body.playerId ? String(body.playerId).slice(0, 48) : randomId('p');
      const existingPlayer = await store.get(`r:${pin}:p:${playerId}`);
      const player = existingPlayer
        ? { ...existingPlayer, name, okulNo, lastSeen: Date.now() }
        : {
            id: playerId,
            name,
            okulNo,
            score: 0,
            streak: 0,
            correctCount: 0,
            answers: {},
            joinedAt: Date.now(),
            lastSeen: Date.now(),
          };
      await store.set(`r:${pin}:p:${playerId}`, player);

      const roster = (await store.get(`r:${pin}:roster`)) || [];
      if (!roster.includes(playerId)) {
        roster.push(playerId);
        await store.set(`r:${pin}:roster`, roster);
      }

      const players = await loadPlayers(store, pin);
      return jsonResp({ ok: true, playerId, state: buildPublicState(meta, players, false, playerId) });
    }

    if (action === 'answer') {
      const playerId = String(body.playerId || '');
      const qIndex = Number(body.qIndex);
      const choice = Number(body.choice);
      if (!playerId || !Number.isInteger(qIndex) || choice < 0 || choice > 3) {
        return jsonResp({ ok: false, error: 'Geçersiz cevap.' }, 400);
      }
      if (meta.status !== 'question' || meta.currentIndex !== qIndex) {
        return jsonResp({ ok: false, error: 'Bu soru artık cevaplamaya kapalı.' }, 400);
      }

      const player = await store.get(`r:${pin}:p:${playerId}`);
      if (!player) return jsonResp({ ok: false, error: 'Oyuncu bulunamadı, tekrar katılın.' }, 404);

      if (player.answers && player.answers[qIndex]) {
        const players = await loadPlayers(store, pin);
        return jsonResp({ ok: true, alreadyAnswered: true, state: buildPublicState(meta, players, false, playerId) });
      }

      const q = meta.questions[qIndex];
      const limitMs = (q.timeLimit || 20) * 1000;
      const elapsedMs = Math.max(0, Date.now() - (meta.questionStartedAt || Date.now()));
      const isCorrect = choice === q.correctIndex;

      let points = 0;
      let newStreak = 0;
      if (isCorrect) {
        newStreak = (player.streak || 0) + 1;
        const speedRatio = Math.max(0, 1 - elapsedMs / limitMs);
        const streakBonus = newStreak >= 3 ? 150 : newStreak === 2 ? 75 : 0;
        points = Math.round(500 + 500 * speedRatio) + streakBonus;
      }

      const updatedPlayer = {
        ...player,
        score: (player.score || 0) + points,
        streak: newStreak,
        correctCount: (player.correctCount || 0) + (isCorrect ? 1 : 0),
        answers: {
          ...(player.answers || {}),
          [qIndex]: { choice, isCorrect, points, elapsedMs },
        },
        lastSeen: Date.now(),
      };
      await store.set(`r:${pin}:p:${playerId}`, updatedPlayer);

      const players = await loadPlayers(store, pin);
      return jsonResp({ ok: true, state: buildPublicState(meta, players, false, playerId) });
    }

    // Host-only transitions
    if (body.hostToken !== meta.hostToken) {
      return jsonResp({ ok: false, error: 'Yetkisiz yönetici işlemi.' }, 403);
    }

    if (action === 'start' || action === 'next') {
      const nextIdx = action === 'start' ? 0 : (meta.currentIndex ?? -1) + 1;
      if (nextIdx >= meta.questions.length) {
        meta.status = 'finished';
      } else {
        meta.status = 'question';
        meta.currentIndex = nextIdx;
        meta.questionStartedAt = Date.now();
      }
      await store.set(`r:${pin}:meta`, meta);
      const players = await loadPlayers(store, pin);
      return jsonResp({ ok: true, state: buildPublicState(meta, players, true, '') });
    }

    if (action === 'reveal') {
      meta.status = 'reveal';
      await store.set(`r:${pin}:meta`, meta);
      const players = await loadPlayers(store, pin);
      return jsonResp({ ok: true, state: buildPublicState(meta, players, true, '') });
    }

    if (action === 'finish') {
      meta.status = 'finished';
      await store.set(`r:${pin}:meta`, meta);
      const players = await loadPlayers(store, pin);
      return jsonResp({ ok: true, state: buildPublicState(meta, players, true, '') });
    }

    return jsonResp({ ok: false, error: 'Bilinmeyen işlem.' }, 400);
  } catch (err) {
    console.error('POST /api/quiz error:', err);
    return jsonResp({ ok: false, error: 'Sunucu hatası.' }, 500);
  }
}
