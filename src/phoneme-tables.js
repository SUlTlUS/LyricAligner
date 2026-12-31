'use strict';

// Pure-frontend G2P tables generated from pypinyin (U+4E00..U+9FA5) and CMUdict.
const ZH_LONG_FINAL_B64 = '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';
const ZH_NO_INIT_B64 = 'AAAAAAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAABAAAAAkAAAAAAAQAAAAAAAABAAAAAAAAAAAAAAQAAAAQAAAAAAAAAAEAAAAAAAACABAAAACAAAAAIAAAAUAAAAAAAAAAAAAAAAAAAAEAAAAAAIAAAAAAAAgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAQAEAQAAAAAAgAEEAAAAAAAAAAAAAAAQAEAAAIACAgCAAAAAAAAAAGAAACAUAAAEAAAAAAAgAAAAAkAAEEAAAAAAAgAAAQAAAAAAAQEAAAAICIAQAEEAAAAAAAAgAAAASCAAAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAIAIAAAAAAAiAACAAAAACAAAAABAgAAEAAAAAAAACAAAABAAAAAAAAAAQAAAQAAAAAAAAAAAAAAAAAAQAAAKIAAAAAAAAAAAAAgQAAAAAAAEAAAAAAACAgAMABAAAAAAIAAAAAIAAABAAQAAAEAACAAAAAAAAAAgAAAAAAAAAAAAAAAAIAAAAAAAAAAAAAAAAAAAAAHAAAAAAAAAAAAgAAIACACAACAAABAQDCQAAAAwAAAAAAAAAAAIAAAAAAAAAAACAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAIAAgAAQAAAAAAAAgAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAJAAAAAAAAABAAAAAAAAAIAAAAAACAIAAAAAAAAAAABBAAAAAAAAAAAAAAABAggAAAAAAAAAAAAAAACAAAAAAAAgBAAAAAgAAAAAAAAgAAAAAAAAAIAAAABAAAAAAAAAAACAAAAAAAAAAAAAAAAQAAAAAAAAAAAEAAAAgIAAAAAQAAAAAAAAAAAAAAAAAASAAAAAAAAAAAAAAAAAABAAAAACgAAAAAAAAAAAAAAAAAAAAAABAAAAAAAAAoAAAAAAAAACAAAgACAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAAgAAAAAAAAAAAAQAAAAAAAAAYAAAAAMAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAACAEAAAAAAAACAAAABAAABQAAAAAQAAAAAAAAQAEAAAQBAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAgAAgAAACAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABQAAAAAAAAEAAAAAABAAAAAAAAAAAAAAAAAAAAAQAAAgAAAAAAAAgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAABABAAAAAAAAAAAAAAQAAAAAAkAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAADAAAAAAAAAAAAAAAIAAAAAAAIAAQAAAAAACAAAAAAAAAAAAAgAAAAQAAQAAAAAAAAAAAgAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgEAAAAAAAAAAAAAQAAAAAAAAAAAGBIAAAAAAQAAAQAgAAAAAAAAAAAAAAAgAAAAAAAAAAAAAAAAAAgAAAAAAQAAAAAEBAAABAAJACAAAAAAAAAAgAAAAAAAAAQAAIAAAAAAAAAADAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAAAAAAAAAAAAAAAAAAABCBAAQAABAAAgAAIAAAAAAAgAAAAAAAEAAAAAAAAAAAAAGAAAAAAAAAAAAAAAAFCAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAQABAAAAAAAAAAAAAAAAAAAABgAAAAAAAAAAAAAAAQAAAAAAAAAABAAAAAAAAAAABgABAAAAAAAAAAAAAAAAAAgAAAAAAAgAAAAAAAQAAAAECAAAAQAAAAAQAAAAAAAAEAAACAAAAAEAgAAAAAAAAAAAAAAAAAAAAAgAAAAAAAAAAAAAAAAAABAAAAAAAAAAAACAAAAAAAAAAAAAAAAgAAAAAAAAAAAAAAAAAAAAAAAAAABAAAAAAAAEAAAAAAAAAgAAAAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAACAAAAAAAAAAAAAAACAEABSAAAAAAAAAAABAACAAAAAAAAACIAQAQAAAABAAEACAAAAAAEAIAAAAAAABAAAAAEAIAAAAAAAAAgAAAAAgACAAAAEAIAAAAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAAAAIAARAAAEAAAAAAAAAAAAAEAAgAAAAAAAAAAAAAAAAgAAAAgAAAAAAAAAAAAAAkAAAAAEACIAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAIAAAABAAAAAAAAAAAAAQAAAAAAAEBAAAAAAAAAQAAABAEAAAAAAAAABAAAAAAABAAAAAAAAAABARAAAAAAAAAAAAAAAAAAAEAAAAAAgAAAAAAAAAAAAAAAAQAAAAgAIAAIAAAAICAAAAAAAAAAAQAAAAAAgAAEIAAAAAAAAAAAIAAAAABAIEAAAIAAAAAAAAQAEEAIgAAAAAAAAAAAAEAAAAAACAAABACAAAAAAAAADAAACAAAAAAAAAAAAAAIAAIAMAAAAAAAGAAAAAAAAAAAAAkAAAAAAAAAAAAAAAAABAIAAACBAAAAAAAAAAggAAAAAAYAAAAAAAAAAAQAAAJAAAAAAAAAAIAAAAAAAAAAAAAEACAAAAAAAAAAAAgAAAAAAAAAAAAAAAAADAAAAAAAADAAAAAAAAAAAAAAAAAAAABAAAEBAAAAAAAAAiAAAAAIAAAAAAAEBAAAAAAAAAAQAAAAIACAAABAGAABAAAAAAgBAAAAAAAAJAAAAAAAAAAAAAgAAABIBCAAAAAAAAAAAAAAAAAAAAAAAAAgAAAgAAAAAAAAAAIAAAAAABgAAAAAAAA';
const EN_WORD_WEIGHTS = {"through":1.56,"though":1.53,"thought":1.56,"queue":1.56,"beautiful":4.4,"people":2.84,"world":1.84,"every":3.28,"heaven":2.84,"forever":3.56,"together":3.84,"believe":2.84,"breathe":1.84,"fire":2.53,"hour":2.25,"choir":2.81,"rhythm":2.84,"ocean":2.81,"heart":1.84,"night":1.81,"light":1.81,"eyes":1.53,"tears":1.84,"dreams":2.12,"smile":2.09,"while":1.81,"time":1.81,"life":1.81,"love":1.56,"roses":3.09,"where":1.56,"there":1.56,"their":1.56,"would":1.56,"could":1.56,"should":1.56,"someone":3.12,"something":3.12,"everything":4.12,"nothing":2.84,"tonight":3.09,"tomorrow":4.09,"yesterday":4.37,"memory":3.56,"melody":3.84,"lonely":3.09,"only":2.81,"always":3.09,"away":2.53,"again":2.56,"against":3.12,"because":2.84,"before":2.84,"behind":3.37,"between":3.12,"beyond":2.84,"change":2.09,"chance":1.84,"close":2.09,"come":1.56,"done":1.56,"gone":1.56,"have":1.56,"give":1.56,"live":1.81,"move":1.56,"prove":1.84,"some":1.56,"none":1.56,"one":1.56,"once":1.84,"two":1.28,"you":1.28,"your":1.56,"our":2.25,"are":1.28,"were":1.28,"here":1.56,"heard":1.56,"earth":1.28,"learn":1.56,"year":1.56,"near":1.56,"fear":1.56,"clear":1.84,"dear":1.56,"bear":1.56,"wear":1.56,"swear":1.84,"break":2.09,"great":2.09,"dead":1.56,"head":1.56,"bread":1.84,"ready":2.56,"heavy":2.56,"steady":2.84,"already":3.84,"water":2.56,"father":2.56,"mother":2.56,"brother":2.84,"other":2.28,"another":3.56,"flower":2.81,"power":2.53,"tower":2.53,"shower":2.53,"shadow":2.81,"window":3.09,"follow":2.81,"hollow":2.81,"sorrow":2.81,"borrow":2.81,"yellow":2.81,"pillow":2.81,"narrow":2.81,"arrow":2.53,"quiet":3.09,"silence":3.37,"science":3.09,"diamond":3.37,"giant":3.09,"lion":2.81,"angel":3.09,"danger":3.09,"stranger":3.65,"finger":2.84,"singer":2.56,"younger":2.84,"longer":2.84,"stronger":3.4,"answer":2.56,"laughter":2.84,"daughter":2.56,"caught":1.56,"taught":1.56,"brought":1.84,"fought":1.56,"bought":1.56,"ought":1.28,"enough":2.56,"tough":1.56,"rough":1.56,"laugh":1.56,"cough":1.56,"high":1.53,"sigh":1.53,"might":1.81,"right":1.81,"sight":1.81,"bright":2.09,"flight":2.09,"fright":2.09,"midnight":3.37,"sunlight":3.37,"moonlight":3.37,"starlight":3.65,"daylight":3.34,"goodbye":3.09,"sky":1.81,"fly":1.81,"cry":1.81,"try":1.81,"why":1.53,"my":1.53,"by":1.53,"lies":1.81,"dies":1.81,"skies":2.09,"fries":2.09,"piece":1.56,"peace":1.56,"friend":2.12,"field":1.84,"yield":1.84,"shield":1.84,"grief":1.84,"brief":1.84,"chief":1.56,"thief":1.56,"build":1.84,"built":1.84,"guilt":1.84,"guitar":2.84,"guess":1.56,"guest":1.84,"guard":1.84,"guide":1.81,"beauty":2.84,"music":3.12,"future":2.84,"nature":2.81,"picture":2.84,"capture":2.84,"treasure":2.84,"pleasure":2.84,"measure":2.56,"sure":1.56,"pure":1.84,"cure":1.84,"desire":3.81,"higher":2.53,"tired":2.81,"wire":2.53,"entire":3.81,"admire":3.09,"inspire":3.37,"empire":3.81,"whole":1.81,"whose":1.56,"who":1.28,"whom":1.56,"write":1.81,"wrong":1.56,"wrap":1.56,"wrist":1.84,"know":1.53,"knew":1.28,"known":1.81,"knee":1.28,"knife":1.81,"knock":1.56,"knot":1.56,"sign":1.81,"design":3.09,"reign":1.81,"foreign":2.84,"island":3.09,"listen":2.84,"often":2.84,"soften":2.84,"castle":2.84,"whistle":2.84,"hustle":2.84,"muscle":2.84,"autumn":2.56,"column":2.84,"solemn":2.84,"climb":2.09,"comb":1.81,"lamb":1.56,"numb":1.56,"thumb":1.56,"bomb":1.56,"tomb":1.56,"womb":1.56,"debt":1.56,"doubt":1.81,"subtle":2.84,"honest":2.84,"honor":2.28,"ghost":2.09,"echo":2.53,"chaos":2.81,"chorus":2.84,"ache":1.53,"stomach":3.12,"school":1.84,"scheme":1.84,"machine":2.84,"shine":1.81,"mine":1.81,"line":1.81,"fine":1.81,"wine":1.81,"pine":1.81,"vine":1.81,"divine":3.09,"define":3.09,"combine":3.37,"blind":2.37,"find":2.09,"kind":2.09,"mind":2.09,"wind":2.09,"wild":2.09,"child":2.09,"mild":2.09,"cold":2.09,"gold":2.09,"hold":2.09,"old":1.81,"sold":2.09,"told":2.09,"bold":2.09,"fold":2.09,"roll":1.81,"soul":1.81,"bowl":1.81,"control":3.65,"most":2.09,"post":2.09,"host":2.09,"lost":1.84,"cost":1.84,"rose":1.81,"chose":1.81,"those":1.81,"nose":1.81,"pose":1.81,"glow":1.81,"flow":1.81,"grow":1.81,"show":1.53,"slow":1.81,"snow":1.81,"blow":1.81,"throw":1.81,"below":2.81,"now":1.53,"how":1.53,"cow":1.53,"bow":1.53,"vow":1.53,"allow":2.53,"crowd":2.09,"cloud":2.09,"loud":1.81,"proud":2.09,"sound":2.09,"round":2.09,"found":2.09,"ground":2.37,"bound":2.09,"wound":2.09,"around":2.81,"down":1.81,"town":1.81,"crown":2.09,"drown":2.09,"brown":2.09,"clown":2.09,"frown":2.09,"gown":1.81,"voice":1.81,"choice":1.81,"noise":1.81,"joy":1.53,"boy":1.53,"toy":1.53,"destroy":3.37,"enjoy":2.81,"employ":3.09,"royal":2.81,"loyal":2.81,"rain":1.81,"pain":1.81,"vain":1.81,"gain":1.81,"main":1.81,"plain":2.09,"train":2.09,"chain":1.81,"brain":2.09,"drain":2.09,"stain":2.09,"remain":3.09,"explain":3.65,"wait":1.81,"faith":1.81,"day":1.53,"way":1.53,"say":1.53,"stay":1.81,"play":1.81,"pray":1.81,"gray":1.81,"may":1.53,"pay":1.53,"lay":1.53,"ray":1.53,"bay":1.53,"today":2.81,"okay":2.78,"dream":1.84,"stream":2.12,"scream":2.12,"cream":1.84,"team":1.56,"beam":1.56,"gleam":1.84,"seem":1.56,"seen":1.56,"been":1.56,"green":1.84,"queen":1.84,"screen":2.12,"sweet":1.84,"street":2.12,"meet":1.56,"feet":1.56,"beat":1.56,"heat":1.56,"seat":1.56,"neat":1.56,"treat":1.84,"repeat":2.84,"part":1.84,"start":2.12,"dark":1.84,"spark":2.12,"mark":1.84,"park":1.84,"star":1.84,"far":1.56,"car":1.56,"scar":1.84,"war":1.56,"door":1.56,"floor":1.84,"more":1.56,"core":1.56,"sore":1.56,"tore":1.56,"wore":1.56,"shore":1.56,"store":1.84,"score":1.84,"never":2.56,"ever":2.28,"over":2.53,"under":2.56,"wonder":2.84,"thunder":2.84,"summer":2.56,"winter":2.84,"river":2.56,"silver":2.84,"mirror":2.56,"better":2.56,"letter":2.56,"matter":2.56,"shatter":2.56,"scatter":2.84,"little":2.84,"middle":2.84,"riddle":2.84,"simple":3.12,"single":3.12,"sparkle":3.4,"circle":2.84,"purple":2.84,"gentle":3.12,"candle":3.12,"handle":3.12,"battle":2.84,"bottle":2.84,"settle":2.84,"pretty":2.84,"city":2.56,"pity":2.56,"empty":2.84,"twenty":3.12,"plenty":3.12,"happy":2.56,"sorry":2.56,"worry":2.28,"hurry":2.28,"carry":2.56,"marry":2.56,"starry":2.84,"story":2.84,"glory":2.84,"history":3.84,"mystery":3.84,"victory":4.12,"century":3.84,"energy":3.56,"fantasy":4.12,"ecstasy":4.12,"symphony":4.12,"harmony":4.12,"destiny":4.12,"eternity":4.84,"infinity":5.12,"reality":4.84,"gravity":4.12,"serenity":4.84,"clarity":4.12,"purity":4.12,"duty":2.56,"party":2.84,"dirty":2.56,"thirty":2.56,"forty":2.84,"fifty":2.84,"sixty":3.12,"seventy":4.12,"eighty":2.53,"ninety":3.09,"hundred":3.4,"thousand":3.37,"million":3.12,"billion":3.12,"second":3.12,"minute":2.84,"moment":3.37,"morning":3.12,"evening":2.84,"sunshine":3.37,"rainbow":3.34,"heartbeat":3.4,"footstep":3.4,"tear":1.56,"years":1.84,"fears":1.84,"ear":1.28,"ears":1.56,"hear":1.56,"appear":2.56,"disappear":4.12,"remember":4.12,"september":4.4,"november":4.37,"december":4.12,"february":5.4,"january":5.12,"saturday":3.84,"wednesday":3.12,"thursday":3.09,"tuesday":2.84,"monday":2.84,"friday":3.09,"sunday":3.09,"baby":2.81,"maybe":2.81,"lady":2.81,"crazy":3.09,"lazy":2.81,"hazy":2.81,"daisy":2.81,"devil":2.84,"evil":2.56,"level":2.84,"rebel":2.84,"travel":3.12,"novel":2.84,"model":2.84,"hotel":3.09,"motel":3.09,"channel":2.84,"tunnel":2.84,"funnel":2.84,"panel":2.84,"petal":2.84,"metal":2.84,"final":3.09,"total":3.09,"local":3.09,"vocal":3.09,"vital":3.09,"fatal":3.09,"special":3.12,"social":3.09,"crucial":3.12,"official":3.84,"artificial":5.4,"superficial":5.4,"nation":3.09,"station":3.37,"passion":2.84,"fashion":2.84,"action":2.84,"fraction":3.4,"motion":3.09,"emotion":4.09,"devotion":4.37,"potion":3.09,"notion":3.09,"vision":2.84,"mission":2.84,"decision":4.12,"illusion":3.84,"confusion":4.68,"delusion":4.12,"explosion":4.93,"question":3.4,"suggestion":4.4,"opinion":4.12,"union":3.12,"companion":4.68,"champion":4.12,"canyon":3.12,"crayons":3.37,"reason":2.84,"season":2.84,"prison":3.12,"poison":3.09,"person":2.84,"lesson":2.84,"blossom":3.12,"awesome":2.56,"handsome":3.12,"ransom":3.12,"freedom":3.12,"kingdom":3.12,"wisdom":3.12,"random":3.12,"seldom":3.12,"phantom":3.12,"symptom":3.4,"system":3.12,"whisper":2.84,"echoes":2.81,"heroes":3.09,"zeroes":3.09,"goes":1.81,"does":1.56,"shoes":1.56,"blues":1.84,"clues":1.84,"views":1.84,"news":1.56,"flew":1.56,"blew":1.56,"grew":1.56,"drew":1.56,"threw":1.56,"chew":1.28,"crew":1.56,"brew":1.56,"dew":1.28,"few":1.56,"new":1.28,"pew":1.56,"sew":1.53,"stew":1.56,"view":1.56};
const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const decodeBase64Bytes = (b64) => {
	if (typeof atob === 'function') {
		const bin = atob(b64);
		const out = new Uint8Array(bin.length);
		for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
		return out;
	}
	if (typeof Buffer !== 'undefined') {
		return new Uint8Array(Buffer.from(b64, 'base64'));
	}
	const clean = b64.replace(/[^A-Za-z0-9+/]/g, '');
	const len = Math.floor((clean.length * 3) / 4);
	const out = new Uint8Array(len);
	let p = 0;
	for (let i = 0; i < clean.length; i += 4) {
		const a = B64_CHARS.indexOf(clean[i]);
		const b = B64_CHARS.indexOf(clean[i + 1]);
		const c = i + 2 < clean.length ? B64_CHARS.indexOf(clean[i + 2]) : -1;
		const d = i + 3 < clean.length ? B64_CHARS.indexOf(clean[i + 3]) : -1;
		if (p < len) out[p++] = (a << 2) | (b >> 4);
		if (c >= 0 && p < len) out[p++] = ((b & 15) << 4) | (c >> 2);
		if (d >= 0 && p < len) out[p++] = ((c & 3) << 6) | d;
	}
	return out;
};
let zhLongBitmap = null;
let zhNoInitBitmap = null;
const getZhCharWeight = (ch) => {
	const code = ch.charCodeAt(0);
	if (code < 0x4E00 || code > 0x9FA5) return 1.08;
	if (!zhLongBitmap) {
		zhLongBitmap = decodeBase64Bytes(ZH_LONG_FINAL_B64);
		zhNoInitBitmap = decodeBase64Bytes(ZH_NO_INIT_B64);
	}
	const idx = code - 0x4E00;
	const byteIdx = idx >> 3;
	const mask = 1 << (idx & 7);
	const isLong = (zhLongBitmap[byteIdx] & mask) !== 0;
	const noInit = (zhNoInitBitmap[byteIdx] & mask) !== 0;
	return 1.0 + (noInit ? 0 : 0.08) + (isLong ? 0.18 : 0);
};
const EN_SYLLABLE_EXCEPTIONS = {
	beautiful: ['beau', 'ti', 'ful'],
	tomorrow: ['to', 'mor', 'row'],
	forever: ['for', 'ev', 'er'],
	together: ['to', 'geth', 'er'],
	remember: ['re', 'mem', 'ber'],
	everything: ['ev', 'ery', 'thing'],
	everyone: ['ev', 'ery', 'one'],
	every: ['ev', 'ery'],
	someone: ['some', 'one'],
	something: ['some', 'thing'],
	nothing: ['noth', 'ing'],
	tonight: ['to', 'night'],
	today: ['to', 'day'],
	yesterday: ['yes', 'ter', 'day'],
	heaven: ['heav', 'en'],
	heavenly: ['heav', 'en', 'ly'],
	people: ['peo', 'ple'],
	memory: ['mem', 'o', 'ry'],
	memories: ['mem', 'o', 'ries'],
	melody: ['mel', 'o', 'dy'],
	lonely: ['lone', 'ly'],
	only: ['on', 'ly'],
	always: ['al', 'ways'],
	away: ['a', 'way'],
	again: ['a', 'gain'],
	against: ['a', 'gainst'],
	because: ['be', 'cause'],
	before: ['be', 'fore'],
	behind: ['be', 'hind'],
	between: ['be', 'tween'],
	beyond: ['be', 'yond'],
	already: ['al', 'read', 'y'],
	another: ['an', 'oth', 'er'],
	wonderful: ['won', 'der', 'ful'],
	emotion: ['e', 'mo', 'tion'],
	universe: ['u', 'ni', 'verse'],
	paradise: ['par', 'a', 'dise'],
	disappear: ['dis', 'ap', 'pear'],
	running: ['run', 'ning'],
	falling: ['fall', 'ing'],
	dreaming: ['dream', 'ing'],
	believing: ['be', 'liev', 'ing'],
	believe: ['be', 'lieve'],
	feeling: ['feel', 'ing'],
	feelings: ['feel', 'ings'],
	holding: ['hold', 'ing'],
	calling: ['call', 'ing'],
	waiting: ['wait', 'ing'],
	starlight: ['star', 'light'],
	moonlight: ['moon', 'light'],
	sunlight: ['sun', 'light'],
	midnight: ['mid', 'night'],
	daylight: ['day', 'light'],
	heartbeat: ['heart', 'beat'],
	goodbye: ['good', 'bye'],
	anyway: ['an', 'y', 'way'],
	anything: ['an', 'y', 'thing'],
	anywhere: ['an', 'y', 'where'],
	never: ['nev', 'er'],
	ever: ['ev', 'er'],
	over: ['o', 'ver'],
	under: ['un', 'der'],
	better: ['bet', 'ter'],
	summer: ['sum', 'mer'],
	winter: ['win', 'ter'],
	river: ['riv', 'er'],
	silver: ['sil', 'ver'],
	shadow: ['shad', 'ow'],
	window: ['win', 'dow'],
	follow: ['fol', 'low'],
	sorrow: ['sor', 'row'],
	flower: ['flow', 'er'],
	power: ['pow', 'er'],
	water: ['wa', 'ter'],
	little: ['lit', 'tle'],
	bottle: ['bot', 'tle'],
	battle: ['bat', 'tle'],
	happy: ['hap', 'py'],
	sorry: ['sor', 'ry'],
	story: ['sto', 'ry'],
	glory: ['glo', 'ry'],
	baby: ['ba', 'by'],
	maybe: ['may', 'be'],
	music: ['mu', 'sic'],
	magic: ['mag', 'ic'],
	broken: ['bro', 'ken'],
	open: ['o', 'pen'],
	eternity: ['e', 'ter', 'ni', 'ty'],
	infinity: ['in', 'fin', 'i', 'ty'],
	reality: ['re', 'al', 'i', 'ty'],
	harmony: ['har', 'mo', 'ny'],
	symphony: ['sym', 'pho', 'ny'],
	destiny: ['des', 'ti', 'ny'],
	history: ['his', 'to', 'ry'],
	mystery: ['mys', 'te', 'ry'],
	silence: ['si', 'lence'],
	diamond: ['di', 'a', 'mond'],
	angel: ['an', 'gel'],
	stranger: ['stran', 'ger'],
	danger: ['dan', 'ger'],
	rainbow: ['rain', 'bow'],
	sunshine: ['sun', 'shine'],
	morning: ['morn', 'ing'],
	evening: ['eve', 'ning'],
	thousand: ['thou', 'sand'],
	million: ['mil', 'lion'],
	second: ['sec', 'ond'],
	minute: ['min', 'ute'],
	moment: ['mo', 'ment'],
	promise: ['prom', 'ise'],
	without: ['with', 'out'],
	within: ['with', 'in'],
	around: ['a', 'round'],
	along: ['a', 'long'],
	alone: ['a', 'lone'],
	alive: ['a', 'live'],
	awake: ['a', 'wake'],
	about: ['a', 'bout'],
	above: ['a', 'bove'],
	across: ['a', 'cross'],
	after: ['af', 'ter'],
	until: ['un', 'til'],
	into: ['in', 'to'],
	onto: ['on', 'to'],
	upon: ['u', 'pon'],
};
const EN_ONSET_3 = new Set(['str', 'spr', 'scr', 'thr', 'shr']);
const EN_ONSET_2 = new Set([
	'bl', 'br', 'ch', 'cl', 'cr', 'dr', 'fl', 'fr', 'gh', 'gl', 'gr',
	'ph', 'pl', 'pr', 'sc', 'sh', 'sk', 'sl', 'sm', 'sn', 'sp', 'st',
	'sw', 'th', 'tr', 'tw', 'wh', 'wr',
]);
const splitEnglishWordToSyllables = (word) => {
	const raw = String(word ?? '');
	if (!raw || raw.length < 4 || !/^[A-Za-z]+(?:'[A-Za-z]+)*$/.test(raw)) return [raw];
	const lower = raw.toLowerCase();
	if (Object.prototype.hasOwnProperty.call(EN_SYLLABLE_EXCEPTIONS, lower)) {
		const template = EN_SYLLABLE_EXCEPTIONS[lower];
		if (template.join('') === lower) {
			const out = [];
			let pos = 0;
			for (const seg of template) {
				out.push(raw.slice(pos, pos + seg.length));
				pos += seg.length;
			}
			return out.length ? out : [raw];
		}
	}
	if (lower.includes("'")) {
		const base = lower.slice(0, lower.indexOf("'"));
		if (base.length < 5) return [raw];
	}
	const core = lower.replace(/'[a-z]*$/, '');
	const nuclei = [];
	const vRe = /[aeiouy]+/g;
	let vm;
	while ((vm = vRe.exec(core)) !== null) {
		nuclei.push([vm.index, vm.index + vm[0].length]);
	}
	if (nuclei.length > 1) {
		const last = nuclei[nuclei.length - 1];
		const endsAtCore = last[1] === core.length;
		if (core.length > 3 && endsAtCore && core[last[0]] === 'e' && last[1] - last[0] === 1
			&& !/(?:le|ee|oe|ye)$/.test(core)) {
			nuclei.pop();
		} else if (core.length > 4 && /[^td]ed$/.test(core) && last[0] === core.length - 2) {
			nuclei.pop();
		} else if (core.length > 4 && /[^sxzch]es$/.test(core) && last[0] === core.length - 2) {
			nuclei.pop();
		}
	}
	if (nuclei.length <= 1) return [raw];
	const cuts = [0];
	for (let i = 0; i < nuclei.length - 1; i += 1) {
		const cStart = nuclei[i][1];
		const cEnd = nuclei[i + 1][0];
		const cLen = cEnd - cStart;
		let cut = cStart;
		if (cLen >= 2) {
			const cluster = core.slice(cStart, cEnd);
			if (cLen >= 3 && EN_ONSET_3.has(cluster.slice(-3))) {
				cut = cEnd - 3;
			} else if (EN_ONSET_2.has(cluster.slice(-2))) {
				cut = cEnd - 2;
			} else {
				cut = cEnd - 1;
			}
		}
		if (cut > cuts[cuts.length - 1] && cut < raw.length) {
			cuts.push(cut);
		}
	}
	cuts.push(raw.length);
	const parts = [];
	for (let i = 0; i < cuts.length - 1; i += 1) {
		if (cuts[i + 1] > cuts[i]) parts.push(raw.slice(cuts[i], cuts[i + 1]));
	}
	return parts.length ? parts : [raw];
};
const ZH_LIGHT_PARTICLES = new Set(['的', '了', '着', '过', '地', '得', '呢', '吗', '吧', '嘛', '么']);
const EN_FUNCTION_WORDS = new Set([
	'the', 'a', 'an', 'of', 'to', 'in', 'on', 'at', 'for', 'and', 'or', 'but', 'nor', 'so', 'as', 'by',
	'is', 'am', 'are', 'was', 'were', 'be', 'been', 'has', 'have', 'had', 'do', 'does', 'did',
	'it', 'its', 'my', 'your', 'his', 'her', 'our', 'their', 'this', 'that', 'with', 'from',
]);

const KANA_DIGRAPHS = {
	'キャ': ['kya'], 'キュ': ['kyu'], 'キョ': ['kyo'], 'キェ': ['kye'],
	'シャ': ['sha', 'sya'], 'シュ': ['shu', 'syu'], 'ショ': ['sho', 'syo'], 'シェ': ['she'],
	'チャ': ['cha', 'tya'], 'チュ': ['chu', 'tyu'], 'チョ': ['cho', 'tyo'], 'チェ': ['che'],
	'ニャ': ['nya'], 'ニュ': ['nyu'], 'ニョ': ['nyo'],
	'ヒャ': ['hya'], 'ヒュ': ['hyu'], 'ヒョ': ['hyo'],
	'ミャ': ['mya'], 'ミュ': ['myu'], 'ミョ': ['myo'],
	'リャ': ['rya'], 'リュ': ['ryu'], 'リョ': ['ryo'],
	'ギャ': ['gya'], 'ギュ': ['gyu'], 'ギョ': ['gyo'],
	'ジャ': ['ja', 'jya', 'zya'], 'ジュ': ['ju', 'jyu', 'zyu'], 'ジョ': ['jo', 'jyo', 'zyo'], 'ジェ': ['je'],
	'ヂャ': ['ja', 'dya'], 'ヂュ': ['ju', 'dyu'], 'ヂョ': ['jo', 'dyo'],
	'ビャ': ['bya'], 'ビュ': ['byu'], 'ビョ': ['byo'],
	'ピャ': ['pya'], 'ピュ': ['pyu'], 'ピョ': ['pyo'],
	'ティ': ['ti'], 'トゥ': ['tu'], 'ディ': ['di'], 'ドゥ': ['du'],
	'ファ': ['fa'], 'フィ': ['fi'], 'フェ': ['fe'], 'フォ': ['fo'],
	'ウィ': ['wi'], 'ウェ': ['we'], 'ウォ': ['wo'],
	'ヴァ': ['va'], 'ヴィ': ['vi'], 'ヴェ': ['ve'], 'ヴォ': ['vo'],
};
const KANA_SINGLES = {
	'ア': ['a'], 'イ': ['i'], 'ウ': ['u'], 'エ': ['e'], 'オ': ['o'],
	'カ': ['ka'], 'キ': ['ki'], 'ク': ['ku'], 'ケ': ['ke'], 'コ': ['ko'],
	'サ': ['sa'], 'シ': ['shi', 'si'], 'ス': ['su'], 'セ': ['se'], 'ソ': ['so'],
	'タ': ['ta'], 'チ': ['chi', 'ti'], 'ツ': ['tsu', 'tu'], 'テ': ['te'], 'ト': ['to'],
	'ナ': ['na'], 'ニ': ['ni'], 'ヌ': ['nu'], 'ネ': ['ne'], 'ノ': ['no'],
	'ハ': ['ha', 'wa'], 'ヒ': ['hi'], 'フ': ['fu', 'hu'], 'ヘ': ['he', 'e'], 'ホ': ['ho'],
	'マ': ['ma'], 'ミ': ['mi'], 'ム': ['mu'], 'メ': ['me'], 'モ': ['mo'],
	'ヤ': ['ya'], 'ユ': ['yu'], 'ヨ': ['yo'],
	'ラ': ['ra'], 'リ': ['ri'], 'ル': ['ru'], 'レ': ['re'], 'ロ': ['ro'],
	'ワ': ['wa'], 'ヰ': ['i'], 'ヱ': ['e'], 'ヲ': ['o', 'wo'], 'ン': ['n', 'm'],
	'ガ': ['ga'], 'ギ': ['gi'], 'グ': ['gu'], 'ゲ': ['ge'], 'ゴ': ['go'],
	'ザ': ['za'], 'ジ': ['ji', 'zi'], 'ズ': ['zu'], 'ゼ': ['ze'], 'ゾ': ['zo'],
	'ダ': ['da'], 'ヂ': ['ji', 'di'], 'ヅ': ['zu', 'du'], 'デ': ['de'], 'ド': ['do'],
	'バ': ['ba'], 'ビ': ['bi'], 'ブ': ['bu'], 'ベ': ['be'], 'ボ': ['bo'],
	'パ': ['pa'], 'ピ': ['pi'], 'プ': ['pu'], 'ペ': ['pe'], 'ポ': ['po'],
	'ヴ': ['vu'],
};

const KO_COMPOUND_VOWELS = new Set([2, 3, 6, 7, 9, 10, 11, 14, 15, 16, 19]);

const getEnSyllableWeight = (part, idx = 0, totalParts = 1) => {
	const lower = String(part ?? '').toLowerCase();
	if (!lower) return 0.45;
	const hasDiph = /ai|ay|oi|oy|ou|ow|au|aw|ei|ey|ie|ea|ee|oo/.test(lower);
	const consonants = (lower.match(/[bcdfghjklmnpqrstvwxz]/g) || []).length;
	let w = Math.max(0.45, (hasDiph ? 1.25 : 1.0) + consonants * 0.25);
	if (totalParts > 1) {
		if (idx === 0 && /^(?:a|be|to|re|un|in|en|de|dis|for|con|com|pre|pro)$/.test(lower)) {
			w *= 0.76;
		} else if (idx === totalParts - 1 && /^(?:ing|ings|ed|er|es|ly|ful|less|ness|ment|tion|sion|ble|ple|tle|dle|gle|cle|ry|ty|ny|dy|zy|py|by|ow|en|on|an|al|el|il|ul)$/.test(lower)) {
			w *= 0.80;
		} else if (idx === 0 || (idx === 1 && totalParts >= 2)) {
			w *= 1.22;
		}
	}
	return w;
};

module.exports = {
	decodeBase64Bytes,
	getZhCharWeight,
	splitEnglishWordToSyllables,
	getEnSyllableWeight,
	ZH_LIGHT_PARTICLES,
	EN_FUNCTION_WORDS,
	EN_WORD_WEIGHTS,
	KANA_DIGRAPHS,
	KANA_SINGLES,
	KO_COMPOUND_VOWELS,
};
