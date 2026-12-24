/*
 * Your own AI, for the AI DJ and JAM (optional). You bring a key from any of the providers below;
 * the browser calls the provider straight from this page, so the key never reaches JukeBoBs. What
 * goes to the provider: song titles, artists and the numbers JukeBoBs measured on your device
 * (tempo, key, energy), or the chords and tempo of your jam. Never audio.
 *
 * The AI can't hear: the beatmatching, phrasing and energy still come from the analysis on your
 * device. What it adds is what it knows about the songs and the music (genres, languages, eras,
 * which songs a crowd sings along to, what a chorus should do), and it reads a plain-words brief.
 * Its answers are checked here before anything plays: every song of yours stays in, mixes that
 * can't be beatmatched become echo outs, values out of range are dropped.
 */
(function (root) {
  'use strict';

  var PROVIDERS = {
    groq: { id: 'groq', name: 'Groq', kind: 'oa', base: 'https://api.groq.com/openai/v1', keyUrl: 'https://console.groq.com/keys', free: true,
      fallback: 'openai/gpt-oss-120b', prefer: [/gpt-oss-120b/, /llama-3\.3-70b/, /gpt-oss-20b/, /qwen/, /llama-4/],
      skip: /whisper|guard|tts|playai|orpheus|compound|distil|allam/i },
    gemini: { id: 'gemini', name: 'Google Gemini', kind: 'gem', base: 'https://generativelanguage.googleapis.com/v1beta', keyUrl: 'https://aistudio.google.com/apikey', free: true,
      fallback: 'gemini-flash-latest', prefer: [/^gemini-[\d.]+-flash$/, /^gemini-flash-latest$/, /^gemini-[\d.]+-pro$/],
      skip: /embedding|aqa|imagen|veo|tts|image|live|audio|learnlm|lite|gemma|robotics|computer|native/i },
    openai: { id: 'openai', name: 'OpenAI', kind: 'oa', base: 'https://api.openai.com/v1', keyUrl: 'https://platform.openai.com/api-keys',
      fallback: 'gpt-5.4-mini', prefer: [/^gpt-[\d.]+-mini$/, /^gpt-[\d.]+(-[a-z]+)?$/],
      skip: /embedding|whisper|tts|dall-e|image|audio|realtime|moderation|transcribe|search|computer|codex|sora|davinci|babbage|instruct|nano|\d{4}-\d{2}-\d{2}|chat-latest|deep-research|-pro$/i },
    anthropic: { id: 'anthropic', name: 'Anthropic Claude', kind: 'ant', base: 'https://api.anthropic.com/v1', keyUrl: 'https://console.anthropic.com/settings/keys',
      fallback: 'claude-opus-5-5', prefer: [/^claude-opus-5-5$/, /^claude-sonnet-5-5$/, /^claude-haiku-5-5$/, /^claude-opus-\d/, /^claude-sonnet-\d/], skip: /\d{8}$/ },
    openrouter: { id: 'openrouter', name: 'OpenRouter', kind: 'oa', base: 'https://openrouter.ai/api/v1', keyUrl: 'https://openrouter.ai/keys', free: true,
      fallback: 'openai/gpt-oss-120b:free', prefer: [/^openai\/gpt-oss-120b:free$/, /^meta-llama\/llama-3\.3-70b-instruct:free$/, /^deepseek\/.*:free$/, /:free$/],
      skip: /image|vision|audio|embed|guard/i },
    mistral: { id: 'mistral', name: 'Mistral', kind: 'oa', base: 'https://api.mistral.ai/v1', keyUrl: 'https://console.mistral.ai/api-keys',
      fallback: 'mistral-medium-latest', prefer: [/^mistral-medium-latest$/, /^mistral-large-latest$/, /^mistral-small-latest$/],
      skip: /embed|moderation|ocr|codestral|pixtral|voxtral|devstral|\d{4}$/i },
    xai: { id: 'xai', name: 'xAI Grok', kind: 'oa', base: 'https://api.x.ai/v1', keyUrl: 'https://console.x.ai',
      fallback: 'grok-4-fast', prefer: [/^grok-[\d.]+-fast/, /^grok-[\d.]+$/, /^grok/], skip: /image|vision|imagine|video/i }
  };
  var ORDER = ['groq', 'gemini', 'openai', 'anthropic', 'openrouter', 'mistral', 'xai'];

  /** The provider a key belongs to, from how it starts (Mistral keys have no prefix: pick it yourself). */
  function detect(key) {
    var k = String(key || '').trim();
    if (/^sk-ant-/.test(k)) return 'anthropic';
    if (/^gsk_/.test(k)) return 'groq';
    if (/^AIza/.test(k)) return 'gemini';
    if (/^sk-or-/.test(k)) return 'openrouter';
    if (/^xai-/.test(k)) return 'xai';
    if (/^sk-/.test(k)) return 'openai';
    return '';
  }
  function mask(key) { var k = String(key || ''); return k.length > 10 ? k.slice(0, 4) + '…' + k.slice(-4) : '…'; }

  /** A version number in a model name, for "newest first": gemini-3.8-flash > gemini-3.6-flash. */
  function ver(id) { var m = /(\d+(?:\.\d+)?)/.exec(id); return m ? parseFloat(m[1]) : 0; }
  /** The models worth offering, the recommended one first. */
  function rankModels(p, ids) {
    var P = PROVIDERS[p]; if (!P) return [];
    var ok = ids.filter(function (id, i) { return id && ids.indexOf(id) === i && !P.skip.test(id); });
    var rank = function (id) { for (var i = 0; i < P.prefer.length; i++) if (P.prefer[i].test(id)) return i; return P.prefer.length; };
    return ok.sort(function (a, b) { return rank(a) - rank(b) || ver(b) - ver(a) || a.length - b.length || (a < b ? -1 : 1); });
  }

  function errOf(P, status, body, model) {
    var msg = '';
    try { var j = JSON.parse(body); msg = (j.error && (j.error.message || j.error)) || j.message || ''; if (typeof msg !== 'string') msg = JSON.stringify(msg); } catch (e) { msg = String(body || '').slice(0, 200); }
    var e;
    if (status === 401 || status === 403) e = new Error('Your ' + P.name + ' key was refused. Check it, or make a new one.');
    else if (status === 404) e = new Error('The model ' + model + ' isn\'t available on your ' + P.name + ' key. Pick another one.');
    else if (status === 402) e = new Error('Your ' + P.name + ' account is out of credit.');
    else if (status === 429) e = new Error('Your ' + P.name + ' key hit its limit for now. Wait a minute and try again.');
    else if (status >= 500) e = new Error(P.name + ' is having trouble right now. Try again in a minute.');
    else e = new Error(P.name + ' said: ' + (msg || 'error ' + status).slice(0, 160));
    e.status = status; e.detail = msg;
    return e;
  }
  function headers(P, key) {
    if (P.kind === 'ant') return { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true', 'content-type': 'application/json' };
    if (P.kind === 'gem') return { 'x-goog-api-key': key, 'content-type': 'application/json' };
    var h = { authorization: 'Bearer ' + key, 'content-type': 'application/json' };
    if (P.id === 'openrouter') h['X-Title'] = 'JukeBoBs';
    return h;
  }
  function req(cfg, url, init, ms, again) {
    var F = cfg.fetch || root.fetch, P = PROVIDERS[cfg.p];
    var ctl = typeof AbortController !== 'undefined' ? new AbortController() : null, timer = null;
    if (ctl) { init.signal = ctl.signal; timer = setTimeout(function () { ctl.abort(); }, ms || 90000); }
    return F(url, init).then(function (r) {
      return r.text().then(function (t) {
        if (timer) clearTimeout(timer);
        if (r.status === 429 && !again) {
          // "try again in 5.6s": wait that long once, if it's short
          var m = /try again in ([\d.]+)\s*s/i.exec(t), ra = r.headers && r.headers.get ? parseFloat(r.headers.get('retry-after')) : NaN, w = m ? parseFloat(m[1]) : ra;
          if (w > 0 && w <= 12) return new Promise(function (ok) { setTimeout(ok, w * 1000 + 300); }).then(function () { return req(cfg, url, Object.assign({}, init, { signal: undefined }), ms, true); });
        }
        if (!r.ok) throw errOf(P, r.status, t, cfg.model);
        return t;
      });
    }, function (e) {
      if (timer) clearTimeout(timer);
      if (e && e.name === 'AbortError') throw new Error(P.name + ' took too long to answer. Try again, or pick a faster model.');
      throw new Error('Couldn\'t reach ' + P.name + '. Check your connection.');
    });
  }

  /** The models your key can use (and a check that the key works). */
  function listModels(cfg) {
    var P = PROVIDERS[cfg.p]; if (!P) return Promise.reject(new Error('Pick your AI provider first.'));
    var h = headers(P, cfg.key); delete h['content-type'];
    if (P.kind === 'gem') return req(cfg, P.base + '/models?pageSize=200', { headers: h }, 20000).then(function (t) {
      return rankModels(cfg.p, (JSON.parse(t).models || []).filter(function (m) { return !m.supportedGenerationMethods || m.supportedGenerationMethods.indexOf('generateContent') >= 0; }).map(function (m) { return String(m.name || '').replace(/^models\//, ''); }));
    });
    // OpenRouter lists its models without a key: check the key on its own
    var check = P.id === 'openrouter' ? req(cfg, P.base + '/key', { headers: h }, 20000) : Promise.resolve();
    return check.then(function () { return req(cfg, P.base + '/models' + (P.kind === 'ant' ? '?limit=100' : ''), { headers: P.id === 'openrouter' ? {} : h }, 20000); })
      .then(function (t) { return rankModels(cfg.p, (JSON.parse(t).data || []).map(function (m) { return m.id; })); });
  }

  function cut(P) { var e = new Error(P.name + '\'s answer was cut off before it finished. Try again, or pick a faster model.'); e.cut = true; return e; }
  /** One question, one answer: the answer's text. o.effort ('low' or 'medium') for models that think first. */
  function chat(cfg, system, user, o) {
    o = o || {};
    var P = PROVIDERS[cfg.p], model = cfg.model || P.fallback, h = headers(P, cfg.key);
    if (P.kind === 'ant') {
      var body = { model: model, max_tokens: 8000, system: system, messages: [{ role: 'user', content: user }] };
      if (/^claude-(opus|sonnet|haiku)-[5-9]|fable|mythos/.test(model)) body.output_config = { effort: o.effort || 'low' };
      return req(cfg, P.base + '/messages', { method: 'POST', headers: h, body: JSON.stringify(body) }).then(function (t) {
        var j = JSON.parse(t);
        if (j.stop_reason === 'refusal') throw new Error('Claude declined that one. Try again, or change the brief.');
        if (j.stop_reason === 'max_tokens') throw cut(P);
        return (j.content || []).filter(function (b) { return b.type === 'text'; }).map(function (b) { return b.text; }).join('');
      });
    }
    if (P.kind === 'gem') {
      var gb = { systemInstruction: { parts: [{ text: system }] }, contents: [{ role: 'user', parts: [{ text: user }] }], generationConfig: { responseMimeType: 'application/json' } };
      return req(cfg, P.base + '/models/' + encodeURIComponent(model) + ':generateContent', { method: 'POST', headers: h, body: JSON.stringify(gb) }).then(function (t) {
        var j = JSON.parse(t), c = (j.candidates || [])[0];
        if (c && c.finishReason === 'MAX_TOKENS') throw cut(P);
        if (!c || !c.content) throw new Error('Gemini didn\'t answer that one' + (j.promptFeedback && j.promptFeedback.blockReason ? ' (' + j.promptFeedback.blockReason.toLowerCase() + ')' : '') + '. Try again.');
        return (c.content.parts || []).filter(function (x) { return !x.thought; }).map(function (x) { return x.text || ''; }).join('');
      });
    }
    var ob = { model: model, messages: [{ role: 'system', content: system }, { role: 'user', content: user }], response_format: { type: 'json_object' } };
    // Groq's free keys count the room kept for the answer against a minute's tokens: keep it to what a plan needs
    // (its "medium" thinking can use all of that up and cut the answer off: low plans well and answers in a second or two)
    if (P.id === 'groq') { ob.max_completion_tokens = 5000; if (/gpt-oss/.test(model)) ob.reasoning_effort = 'low'; }
    var send = function (b) { return req(cfg, P.base + '/chat/completions', { method: 'POST', headers: h, body: JSON.stringify(b) }); };
    return send(ob).catch(function (e) {
      // a model that can't promise JSON: ask again without the promise (the prompt still asks for JSON)
      if (e.status === 400 && /response_format|json/i.test(e.detail || '')) { delete ob.response_format; return send(ob); }
      throw e;
    }).then(function (t) {
      var j = JSON.parse(t), ch = j.choices && j.choices[0], m = ch && ch.message;
      if (ch && ch.finish_reason === 'length') throw cut(P);
      if (!m || !m.content) throw new Error(P.name + ' sent back an empty answer. Try again.');
      return m.content;
    });
  }

  /** The JSON in an answer, with or without a code fence or words around it. */
  function parseJSON(text) {
    var t = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
    try { return JSON.parse(t); } catch (e) {}
    var a = t.indexOf('{'), b = t.lastIndexOf('}');
    if (a >= 0 && b > a) { try { return JSON.parse(t.slice(a, b + 1)); } catch (e) {} }
    throw new Error('The AI\'s answer couldn\'t be read. Try again.');
  }
  /** Ask, and read the JSON. An answer cut off while the model was still thinking is asked once more, thinking less. */
  function ask(cfg, P, o) {
    o = o || {};
    return chat(cfg, P.system, P.user, o).catch(function (e) {
      if (e.cut && o.effort !== 'low') return chat(cfg, P.system, P.user, Object.assign({}, o, { effort: 'low' }));
      throw e;
    }).then(parseJSON);
  }

  // ---------- the AI DJ: a set from your songs
  var VIBE_WORDS = {
    party: 'warm up, build to the peak about 70% of the way in, then ease down a little',
    late: 'a slow start (dinner, people arriving), then a big finish at the very end',
    waves: 'waves: up to a peak, a breather, up again, and end on a high',
    peak: 'high energy from start to end',
    climb: 'a steady climb from calm to the biggest songs at the end',
    chill: 'chill all the way, gentle rises only',
    down: 'start at the top and wind down to calm (the end of the night, an after-party)'
  };
  /**
   * The question for a set. s.songs: [{ id, t, a, bpm, cam, key, e, mood, genre, mins, mine }]
   * (e: energy 0-1 measured on the device); s.vibe, s.len ('auto', seconds or 'full'), s.fillers,
   * s.keep, s.brief (the party in your words), s.count (songs in a set from the library alone).
   */
  function setPrompt(s) {
    var mineN = s.songs.filter(function (x) { return x.mine; }).length, maxF = mineN ? Math.max(1, Math.ceil(mineN / 3)) : 0;
    var system = [
      'You are an experienced party and club DJ planning tonight\'s set. You get each song\'s title and artist, plus numbers measured from the audio: tempo (bpm), key (Camelot), energy (0 to 1, ranked against the other songs) and a mood. Use what you know about the songs and artists too: genre, language, era, how well known they are, which ones a crowd sings along to.',
      'Rules:',
      '1. There are ' + mineN + ' songs with "mine": true (ids m1 to m' + mineN + '). Every one of them must appear exactly once.',
      mineN ? (s.fillers ? '2. Songs with "mine": false are royalty-free fillers. Use one only where it helps: between two songs more than 16% apart in tempo (pick one whose bpm sits between theirs, so both joins can be beatmatched), or to warm the room up first. At most ' + maxF + '.' : '2. Use no songs with "mine": false.')
        : '2. Build a set of about ' + (s.count || 10) + ' of these songs.',
      s.keep ? '3. Keep the "mine" songs in the order given. You may only put fillers between them.' : '3. Order the songs for the shape of the night: ' + (VIBE_WORDS[s.vibe] || VIBE_WORDS.party) + '. Keep genres, languages and eras flowing where you can, and avoid big jumps in tempo or energy.',
      '4. Group the songs into 3 to 6 sections that follow the shape of the night (for example Warm-up, Build, Peak, Cool-down) and give each song its "section". Songs of one section must be next to each other in "order". Inside a section the device fixes the exact order by tempo and key; you decide which songs go in which section, and the order of the sections. Each song lists "smooth": the songs it beatmatches into cleanly; keep those together where you can. Every change should be beatmatched: put songs within 16% of each other\'s tempo next to each other (the device rides the tempo over 8 bars to close gaps up to 16%).',
      '5. For each song pick the mix into the next one: "blend" (both play in time with a bass swap halfway: tempos close and keys compatible, 16 or 32 beats), "swap" (a short swap on the beat when keys clash, 4 or 8 beats), "filter" (bringing the energy down, 16 beats), "drop" (lifting the energy: a build, then the next song lands on the one, 8 beats), "echo" (only where tempos are more than 16% apart and can\'t be beatmatched: echo out, the next one drops in clean, 8 beats). Compatible Camelot keys: the same number, one number apart with the same letter, or the same number with the other letter.',
      '6. "play": how much of each song to play. "auto" (the default: the stretch where it stays strong, measured on the device), "short" (about 1.5 minutes), "best" (2.5), "long" (3.5) or "full". Give the songs a crowd loves more time, the weaker ones less.' + (s.len !== 'auto' ? ' The host asked for ' + (s.len === 'full' ? 'whole songs' : 'about ' + Math.round(s.len / 60 * 2) / 2 + ' minutes of each') + ', so only change that for a good reason.' : ''),
      (s.style === 'smooth' ? 'The host wants it smooth: prefer long blends (32 beats) wherever tempos and keys allow.\n' : s.style === 'punchy' ? 'The host wants it punchy: keep changes short (8 beats), lift with drops, avoid long blends.\n' : '') + '7. "why": one short, friendly sentence about the move, for the guests\' screen. "genre": your short genre label for the song.',
      'Answer with JSON only, no other text: {"name": "a short name for the set", "note": "one sentence about the plan", "order": [{"id": "m1", "section": "Warm-up", "genre": "...", "play": "auto", "mix": "blend", "beats": 16, "why": "..."}]}. mix, beats and why describe the move into the next song; the last song has "mix": null.'
    ].join('\n');
    var user = JSON.stringify({ night: s.vibe, brief: s.brief || '', songs: s.songs });
    return { system: system, user: user };
  }
  /**
   * The AI's set, checked: songs it made up are dropped, repeats too; a song of yours it left out goes
   * in at the end; with "keep my order" yours stay in your order; no more fillers than allowed.
   */
  function checkSet(r, s) {
    var by = {}, fixes = [], mine = s.songs.filter(function (x) { return x.mine; });
    s.songs.forEach(function (x) { by[x.id] = x; });
    var maxF = mine.length ? (s.fillers ? Math.max(1, Math.ceil(mine.length / 3)) : 0) : Infinity, nf = 0, seen = {}, out = [], bad = 0;
    var MIX = { blend: 1, swap: 1, filter: 1, drop: 1, echo: 1 }, PLAY = { auto: 1, short: 1, best: 1, long: 1, full: 1 };
    ((r && r.order) || []).forEach(function (x) {
      var id = x && (typeof x === 'string' ? x : x.id); if (!by[id]) { if (id) bad++; return; }
      if (seen[id]) return;
      if (!by[id].mine && mine.length && nf >= maxF) return;
      seen[id] = 1; if (!by[id].mine) nf++;
      out.push({ id: id, section: typeof x.section === 'string' ? x.section.slice(0, 30) : '', genre: typeof x.genre === 'string' ? x.genre.slice(0, 40) : '', play: PLAY[x.play] ? x.play : '', mix: MIX[x.mix] ? x.mix : '', beats: +x.beats || 0, why: typeof x.why === 'string' ? x.why.slice(0, 200) : '' });
    });
    if (bad) fixes.push(bad + ' song' + (bad > 1 ? 's' : '') + ' it named weren\'t on the list, so they\'re out');
    var missing = mine.filter(function (x) { return !seen[x.id]; });
    if (missing.length) { missing.forEach(function (x) { out.push({ id: x.id, section: '', genre: '', play: '', mix: '', beats: 0, why: '', missing: true }); }); fixes.push(missing.length + ' of your songs it left out went in where they join best'); }
    if (s.keep && mine.length) {
      var want = mine.map(function (x) { return x.id; }), k = 0, moved = false;
      var keepMine = {}; out.forEach(function (x) { if (by[x.id].mine) keepMine[x.id] = x; });
      out = out.map(function (x) { if (!by[x.id].mine) return x; var w = keepMine[want[k++]]; if (w.id !== x.id) moved = true; return w; });
      if (moved) fixes.push('your songs went back in your order');
    }
    if (!out.length) throw new Error('The AI didn\'t send a set back. Try again.');
    return { order: out, name: typeof r.name === 'string' ? r.name.slice(0, 60) : '', note: typeof r.note === 'string' ? r.note.slice(0, 240) : '', fixes: fixes };
  }

  // ---------- JAM: say it, and ideas for what to play next
  function jamLists(J) {
    var T = J.TONES, ids = function (p) { return T[p].map(function (x) { return x.id + ' (' + x.name + ')'; }).join(', '); };
    return 'genre: one of ' + Object.keys(J.GENRES).map(function (k) { return k + ' (' + J.GENRES[k].name + ')'; }).join(', ') + '.\n'
      + 'kit: ' + ids('kit') + '. bass: ' + ids('bass') + '. keys: ' + ids('keys') + '. pads: ' + ids('pads') + '.\n'
      + 'meter: 4/4, 3/4 or 6/8. bpm: 50 to 200. key like "A minor" or "F# major". chords: 2 to 8 names like "Am", "F", "Cmaj7", "G7", "Bdim", "Em7".';
  }
  function jamSayPrompt(text, J) {
    return {
      system: 'You set up JAM, a band in the browser (drums, bass, keys and pads), from what a musician asks for in their own words. Pick what fits the request best, using what you know about the styles, songs and artists they mention.\n'
        + jamLists(J) + '\nfx (all optional, numbers 0 to 100): reverb, delay, chorus, drive, lofi, pump (sidechain), filter (-100 darker to 100 thinner); space: room, plate or hall; delayTime: 1/16, 1/8, 1/8d or 1/4.\n'
        + 'swing: 0.5 (straight) to 0.75. human: 0 (on the grid) to 1 (loose).\n'
        + 'Answer with JSON only: {"genre": "...", "bpm": 100, "meter": "4/4", "key": "C major", "chords": ["C", "Am", "F", "G"], "swing": 0.5, "human": 0.5, "kit": "...", "bass": "...", "keys": "...", "pads": "...", "fx": {}, "note": "one short sentence about what you made"}',
      user: String(text || '').slice(0, 600)
    };
  }
  function clampN(x, a, b) { x = +x; return isFinite(x) ? Math.max(a, Math.min(b, x)) : null; }
  /** The chords and key in JAM's own form, read by JAM's own parser (it knows the chord names). */
  function chordsOf(J, key, names) {
    var list = (names || []).filter(function (n) { return typeof n === 'string' && /^[A-G](#|b)?(maj7|M7|m7|m|7|dim)?$/.test(n.trim()); }).slice(0, 8).map(function (n) { return n.trim(); });
    var p = J.parsePrompt((key ? 'in ' + key + ' ' : '') + (list.length >= 2 ? 'chords ' + list.join(' ') : '')).spec;
    return { key: p.key && !p.key.filled ? { tonic: p.key.tonic, mode: p.key.mode } : null, chords: list.length >= 2 && p.chords && p.chords.length >= 2 ? p.chords : null };
  }
  /** The AI's settings, checked against what JAM has: { spec, fx, heard }. */
  function checkJamSay(r, J) {
    r = r || {};
    var spec = {}, fx = {}, heard = [], T = J.TONES, tone = function (part, v) { return T[part].some(function (x) { return x.id === v; }) ? v : null; };
    var name = function (part, id) { return (T[part].filter(function (x) { return x.id === id; })[0] || {}).name; };
    if (J.GENRES[r.genre]) spec.genre = r.genre;
    if (J.METERS[r.meter]) spec.meter = r.meter;
    var b = clampN(r.bpm, 50, 200); if (b) spec.bpm = Math.round(b);
    var kc = chordsOf(J, typeof r.key === 'string' ? r.key : '', r.chords);
    if (kc.key) spec.key = kc.key;
    if (kc.chords) { spec.chords = kc.chords; if (!spec.key) spec.key = { tonic: kc.chords[0].root, mode: /^m(in)?/.test(kc.chords[0].quality) ? 'minor' : 'major' }; }
    var sw = clampN(r.swing, 0.5, 0.75); if (sw != null) spec.swing = sw;
    var hu = clampN(r.human, 0, 1); if (hu != null) spec.human = hu;
    if (tone('kit', r.kit)) spec.kit = r.kit;
    if (tone('bass', r.bass)) spec.bassTone = r.bass;
    if (tone('keys', r.keys)) spec.keysTone = r.keys;
    if (tone('pads', r.pads)) spec.padsTone = r.pads;
    var f = r.fx || {};
    ['reverb', 'delay', 'chorus', 'drive', 'lofi', 'pump'].forEach(function (k) { var v = clampN(f[k], 0, 100); if (v != null) fx[k] = Math.round(v); });
    var fl = clampN(f.filter, -100, 100); if (fl != null) fx.filter = Math.round(fl);
    if (/^(room|plate|hall)$/.test(f.space)) fx.space = f.space;
    if (/^(1\/16|1\/8|1\/8d|1\/4)$/.test(f.delayTime)) fx.delayTime = f.delayTime;
    if (spec.meter) heard.push({ k: 'Time', v: spec.meter });
    if (spec.genre) heard.push({ k: 'Groove', v: J.GENRES[spec.genre].name });
    if (spec.bpm) heard.push({ k: 'Tempo', v: spec.bpm + ' BPM' });
    if (spec.key) heard.push({ k: 'Key', v: J.NOTE_NAMES[spec.key.tonic] + ' ' + spec.key.mode });
    if (spec.chords) heard.push({ k: 'Chords', v: spec.chords.map(function (c) { return c.name; }).join(' – ') });
    if (spec.kit) heard.push({ k: 'Drums', v: name('kit', spec.kit) });
    if (spec.bassTone) heard.push({ k: 'Bass', v: name('bass', spec.bassTone) });
    if (spec.keysTone) heard.push({ k: 'Keys', v: name('keys', spec.keysTone) });
    if (spec.padsTone) heard.push({ k: 'Pads', v: name('pads', spec.padsTone) });
    if (spec.swing != null) heard.push({ k: 'Feel', v: spec.swing > 0.52 ? 'Swung' : 'Straight' });
    if (Object.keys(fx).length) heard.push({ k: 'Effects', v: Object.keys(fx).filter(function (k) { return k !== 'delayTime' && k !== 'space'; }).join(', ') || fx.space });
    if (!heard.length) throw new Error('The AI didn\'t send settings JAM can use. Try again, or say it another way.');
    return { spec: spec, fx: fx, heard: heard, note: typeof r.note === 'string' ? r.note.slice(0, 200) : '' };
  }
  /** Ideas for the jam that's playing. t: { genre, bpm, meter, key, chords: [names], heard }. */
  function jamIdeasPrompt(t, J) {
    return {
      system: 'You are a session musician and arranger helping someone jam with JAM, a band in the browser. Suggest 3 ideas for where to take the jam next: for example a chorus that lifts, a bridge, a darker turn, a key change, a new groove. Each idea is a new chord progression: never the one playing now (the "chords" you get), though it can share some chords with it. Each idea must be playable by JAM.\n'
        + jamLists(J) + '\nAnswer with JSON only: {"ideas": [{"title": "2 to 5 words", "why": "one short sentence on what it does and how to play over it", "chords": ["..."], "key": "optional new key", "genre": "optional genre id", "bpm": optional, "keys": "optional keys id", "pads": "optional pads id"}]}',
      user: JSON.stringify(t)
    };
  }
  function checkIdeas(r, J, key, now) {
    var out = [], was = (now || []).join(' ');
    ((r && r.ideas) || []).slice(0, 4).forEach(function (x) {
      if (!x) return;
      var kc = chordsOf(J, typeof x.key === 'string' && x.key ? x.key : key, x.chords);
      if (!kc.chords || kc.chords.map(function (c) { return c.name; }).join(' ') === was) return; // the chords playing now aren't an idea
      var tone = function (part, v) { return J.TONES[part].some(function (y) { return y.id === v; }) ? v : null; };
      out.push({ title: String(x.title || 'An idea').slice(0, 40), why: String(x.why || '').slice(0, 200), chords: kc.chords, key: typeof x.key === 'string' && x.key && kc.key ? kc.key : null,
        genre: J.GENRES[x.genre] ? x.genre : null, bpm: clampN(x.bpm, 50, 200), keysTone: tone('keys', x.keys), padsTone: tone('pads', x.pads) });
    });
    if (!out.length) throw new Error('The AI\'s ideas didn\'t have chords JAM can play. Try again.');
    return out;
  }

  var API = { PROVIDERS: PROVIDERS, ORDER: ORDER, detect: detect, mask: mask, rankModels: rankModels, listModels: listModels, chat: chat, parseJSON: parseJSON, ask: ask,
    setPrompt: setPrompt, checkSet: checkSet, VIBE_WORDS: VIBE_WORDS, jamSayPrompt: jamSayPrompt, checkJamSay: checkJamSay, jamIdeasPrompt: jamIdeasPrompt, checkIdeas: checkIdeas };
  if (typeof module === 'object' && module && module.exports) module.exports = API;
  root.JBAI = API;
})(typeof window !== 'undefined' ? window : globalThis);
