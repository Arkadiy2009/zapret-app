// Разбор general*.bat. Аргументы winws берём из самих файлов запрета,
// поэтому новые и изменённые способы подхватываются при обновлении без правки кода.
const fs = require('fs');
const path = require('path');

const natural = s => s.replace(/(\d+)/g, n => n.padStart(8, '0'));

function listBatFiles(coreDir) {
  return fs.readdirSync(coreDir)
    .filter(f => /\.bat$/i.test(f) && !/^service/i.test(f))
    .sort((a, b) => natural(a).localeCompare(natural(b)));
}

function tokenize(text) {
  const out = [];
  let cur = '', has = false, quoted = false;
  for (const ch of text) {
    if (ch === '"') { quoted = !quoted; has = true; }
    else if (!quoted && /\s/.test(ch)) { if (has) out.push(cur); cur = ''; has = false; }
    else { cur += ch; has = true; }
  }
  if (has) out.push(cur);
  return out;
}

// С 2.0.0 Flowseal работает на ядре zapret2 (winws2.exe), до неё на winws.exe.
// Старое ядро остаётся нужным для отката, поэтому понимаем оба.
const EXES = ['winws2.exe', 'winws.exe'];

function coreExe(coreDir) {
  const name = EXES.find(n => fs.existsSync(path.join(coreDir, 'bin', n)));
  if (!name) throw new Error('В папке запрета нет winws2.exe и winws.exe');
  return path.join(coreDir, 'bin', name);
}

function parseBat(text, vars) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex(l => /winws2?\.exe"/i.test(l));
  if (start < 0) throw new Error('В файле нет запуска winws');
  const exe = lines[start].match(/(winws2?\.exe)"/i)[1].toLowerCase();
  // Команда идёт до первой строки без ^ в конце, пустые строки между частями пропускаются
  const parts = [];
  for (const l of lines.slice(start)) {
    if (!l.trim()) continue;
    parts.push(l.replace(/\^\s*$/, ''));
    if (!/\^\s*$/.test(l)) break;
  }
  const joined = parts.join(' ');
  const after = joined.slice(joined.search(/winws2?\.exe"/i) + exe.length + 1);
  const expanded = after
    .replace(/%(\w+)%/g, (m, name) => (name in vars ? vars[name] : m))
    .replace(/\^!/g, '!');
  const left = expanded.match(/%\w+%/);
  if (left) throw new Error(`Неизвестная переменная ${left[0]}`);
  // winws2 ищет .bin из blobs.lua в текущей папке, а служба стартует из System32.
  // service.bat поэтому ставит --chdir (перейти в папку программы), делаем так же
  return exe === 'winws2.exe' ? ['--chdir', ...tokenize(expanded)] : tokenize(expanded);
}

// Режим YouTube WS (с 2.0.0) читаем из service.bat, как сам service.bat:
// список режимов, режим по умолчанию и шаблоны аргументов. Выбор хранится в utils/youtube_ws.enabled
function youtubeVars(coreDir, lua) {
  const none = { YoutubeWSOptions: '', YoutubeWSProfile: '', YoutubeWSMode: null };
  const text = fs.readFileSync(path.join(coreDir, 'service.bat'), 'utf8');
  if (!/:youtube_ws_status/.test(text)) return none;
  const modes = {};
  for (const m of text.matchAll(/^\s*call :youtube_ws_mode ([\w-]+)(?: "([^"]*)")?(?: "([^"]*)")?\s*$/gm)) modes[m[1].toLowerCase()] = { actions: m[2] || '', extra: m[3] || '' };
  const file = path.join(coreDir, 'utils', 'youtube_ws.enabled');
  const saved = fs.existsSync(file) ? (fs.readFileSync(file, 'utf8').match(/^mode=([a-z][a-z0-9-]*)\s*$/im) || [])[1] : null;
  const def = (text.match(/if not exist "%YoutubeWSFile%" set "YoutubeWSRequestedMode=([\w-]+)"/i) || [])[1];
  const wanted = (saved || def || 'disabled').toLowerCase();
  const mode = wanted in modes ? wanted : 'disabled';
  if (mode === 'disabled') return { ...none, YoutubeWSMode: mode };
  // Первые set с пустым значением только сбрасывают переменные, шаблон начинается с --
  const opts = (text.match(/^\s*set "YoutubeWSOptions=(--.*)"\s*$/m) || [])[1];
  const prof = (text.match(/^\s*set "YoutubeWSProfile=(--.*)"\s*$/m) || [])[1];
  if (!opts || !prof) throw new Error('Не удалось прочитать настройки YouTube WS из service.bat');
  const { actions, extra } = modes[mode];
  return {
    YoutubeWSOptions: [opts.replace(/\.\.\\lua\\/gi, () => lua), extra].filter(Boolean).join(' '),
    YoutubeWSProfile: prof.replace(/%YoutubeWSActions%/g, () => actions),
    YoutubeWSMode: mode,
  };
}

// Значения с путём в binPath службы идут в кавычках, как в service.bat
function toBinPath(exe, args) {
  const quote = a => {
    const m = a.match(/^(--[^=]+=)(.*)$/);
    return m && /[:\\ ]/.test(m[2]) ? `${m[1]}"${m[2]}"` : a;
  };
  return `"${exe}" ${args.map(quote).join(' ')}`;
}

function strategyName(file) {
  const base = file.replace(/\.bat$/i, '');
  const inner = (base.match(/\((.+)\)/) || [])[1];
  if (!inner) return 'Стандартный';
  if (inner === 'EXP') return 'Экспериментальный';
  return inner.replace('FAKE TLS AUTO', 'Авто TLS').replace('SIMPLE FAKE', 'Простой').trim();
}

function strategyTech(args) {
  const set = new Set();
  for (const a of args) {
    const m = a.match(/^--dpi-desync=(.+)$/);
    if (m) m[1].split(',').forEach(x => set.add(x));
    // zapret2: --lua-desync=имя:параметры. wssize и send — общая часть всех способов, не показываем
    const l = a.match(/^--lua-desync=([\w-]+)/);
    if (l && !/^(wssize|send$)/.test(l[1])) set.add(l[1]);
  }
  return [...set].join(', ');
}

function loadStrategies(coreDir, vars) {
  return listBatFiles(coreDir).map(file => {
    const args = parseBat(fs.readFileSync(path.join(coreDir, file), 'utf8'), vars);
    return { id: file, file, name: strategyName(file), tech: strategyTech(args), args };
  });
}

function coreVersion(coreDir) {
  const text = fs.readFileSync(path.join(coreDir, 'service.bat'), 'utf8');
  return (text.match(/LOCAL_VERSION=([^"\r\n]+)/) || [])[1] || null;
}

function validateCore(dir) {
  for (const f of ['service.bat', 'bin/WinDivert64.sys', 'bin/WinDivert.dll', 'bin/cygwin1.dll', 'lists/list-general.txt', 'lists/list-exclude.txt']) {
    if (!fs.existsSync(path.join(dir, f))) throw new Error(`В архиве нет файла ${f}`);
  }
  const exe = path.basename(coreExe(dir));
  if (exe === 'winws2.exe' && !fs.existsSync(path.join(dir, 'lua', 'blobs.lua'))) throw new Error('В архиве нет файла lua/blobs.lua');
  const vars = { BIN: 'C:\\b\\', LISTS: 'C:\\l\\', LUA: 'C:\\u\\', GameFilter: '12', GameFilterTCP: '12', GameFilterUDP: '12', ...youtubeVars(dir, 'C:\\u\\') };
  const list = loadStrategies(dir, vars);
  if (!list.length) throw new Error('В архиве нет ни одного способа');
  return list.length;
}

module.exports = { EXES, coreExe, listBatFiles, parseBat, tokenize, toBinPath, strategyName, strategyTech, loadStrategies, youtubeVars, coreVersion, validateCore };
