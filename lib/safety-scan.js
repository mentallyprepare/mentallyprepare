// Safety scan for anything a user writes: crisis language and personal details
// that could identify them to an anonymous partner.
//
// The personal-detail check blocks saving until the user confirms, so every
// pattern must need an explicit marker (an @, a colon, a digit, a domain, or a
// platform name next to "id"/"handle"). Bare short aliases such as "x", "sc",
// "ig" or "yt" used to match inside ordinary words ("anxious", "school",
// "ignored", "everything") and rejected normal journal entries.

const SAFETY_KEYWORDS = [
  'suicide', 'kill myself', 'end my life', 'want to die', 'self harm', 'self-harm',
  'cutting myself', 'overdose', 'no reason to live', 'can\'t go on',
  'hurt myself', 'ending it all', 'take my life', 'not worth living'
];

// Phrases that ask for contact off the platform. Bare platform names are not
// here: writing "I deleted instagram tonight" reveals nothing about the writer.
const CONTACT_PHRASES = ['@gmail', '@yahoo', '@hotmail', '@outlook'];
// Contact requests, unless negated: "I asked him not to message me on
// Instagram" turns contact down rather than asking for it.
const CONTACT_REQUEST = /(?<!\b(?:not|never|don'?t|do not|stop|nobody|no one|won'?t)\s+(?:to\s+|ever\s+)?)\b(?:my\s+number\s+is|my\s+phone\s+number\s+is|call\s+me\s+(?:at|on)|text\s+me\s+at|message\s+me\s+on)\b/i;

// "dm me" as a request: at the start of a sentence or after a request word.
// "my friends DM me every day" describes something and is not a request.
const DM_REQUEST = /(?:^|[.!?,;:\n(]\s*|\b(?:just|pls|please|plz|so|then|and|or|you can|can you|could you|would you|will you|you could|you should|u can|can u|could u|maybe|feel free to|go ahead and)\s+)dm\s+me\b/i;

const PLATFORMS = 'instagram|insta|snapchat|snap|whatsapp|facebook|twitter|telegram|linkedin|youtube|discord|threads|tiktok|reddit|pinterest|bereal';
const SHORT_PLATFORMS = 'ig|sc|fb|wa|yt|x|tg';
// "x" also means "ex" ("my x is back"), so patterns that accept a plain word
// after the platform leave it out.
const SHORT_PLATFORMS_NO_X = 'ig|sc|fb|wa|yt|tg';

// A token that looks like a handle rather than a word: it starts with @, or it
// has a letter plus a digit, an underscore, or a dot between characters
// ("anu_23", "anu.k", "kavya22"). Plain words ("nothing", "much") and bare
// numbers ("200") are prose. A sentence-ending period does not count.
const HANDLE = '(?:@[a-z0-9_.]{2,}|(?=[a-z0-9_.]*[a-z])[a-z0-9_.]*(?:\\d|_|[a-z0-9]\\.[a-z0-9])[a-z0-9_.]*)';

// One-word verdicts people write after a platform name; not usernames.
const LABEL_PROSE = 'nothing|everything|gone|deleted|again|never|same|boring|exhausting|draining|toxic|useless|addictive|uninstalled|off|done|enough|none|much|less|more|worse|better|fine|empty|scrolling|still|always';

// Words people use to describe a username rather than give one.
const NAME_PROSE = `${LABEL_PROSE}|annoying|weird|old|embarrassing|cringe|private|public|changed|long|short|silly|dumb|stupid|funny|cute|random|taken|new|hidden|gone|deactivated|dead|inactive|quiet|locked|banned|down|broken|full|mostly|basically|just|so|too|very|really|where|what|pretty|kind|kinda|not|literally|honestly|actually|quite|super|totally|now|from|of|in|on|at|for|my|the|your|his|her|their|an|also|probably|back|over|alive|bad|good|great|okay|nice|proud|bored|tired|sad|happy|free|clean|quiet|cleaner|calmer|why|how|today|tonight|tomorrow|yesterday|later|soon|lol|ugh|meh|yes|yeah|nope`;
// A plain word that ends the phrase: "anushka", "anushka?", "\"anushka\"".
const PLAIN_NAME_AT_END = `["'“‘]?(?!(?:${NAME_PROSE})\\b)[a-z]{3,30}\\s*(?:$|[\\n,;!?)"'”’]|[.:](?:\\s|$)|(?:and|or)\\s)`;

// After an explicit id/handle/username label a name may be two words:
// "my instagram handle is Kavya Sharma".
const LABELLED_NAME_AT_END = `["'“‘]?(?!(?:${NAME_PROSE})\\b)[a-z]{3,30}(?:\\s+(?!(?:${NAME_PROSE})\\b)[a-z]{2,30})?\\s*(?:$|[\\n,;!?)"'”’]|[.:](?:\\s|$)|(?:and|or)\\s)`;

// Each pattern is "strong" (an unmistakable contact detail: a handle-like
// token, a profile link, an @handle, "add me on ...") or a heuristic match on
// plain words ("instagram: anushka", "my insta is kavya"), which ordinary
// writing can trip. Replies refuse strong matches outright and let the writer
// confirm heuristic ones, the same way entries do.
// Words that start a sentence rather than name an account.
const FUNCTION_WORDS = 'this|that|these|those|it|its|is|was|are|were|be|been|and|but|because|when|why|how|who|what|which|i|im|ive|you|we|they|he|she|there|here|has|have|had|can|could|would|should|will|did|does|do|every|all|some|any|no|nothing';

const SOCIAL_PATTERNS = [
  // "insta: anu_23", "ig - kavya_22", "snap: anu.k", "insta: @anushka".
  // After a bare separator only a handle-like token counts, so
  // "I scrolled instagram: nothing helped" and "x-ray" stay prose.
  { strong: true, re: new RegExp(`\\b(?:${PLATFORMS}|${SHORT_PLATFORMS})\\s*[:=-]\\s*${HANDLE}`, 'i') },
  // "instagram: anushka" - a plain word after a platform label and colon, when
  // that word ends the phrase. "instagram: nothing helped" continues as a
  // sentence, and one-word verdicts ("instagram: gone.") stay prose.
  { strong: false, re: new RegExp(`\\b(?:${PLATFORMS}|${SHORT_PLATFORMS_NO_X})\\s*[:=]\\s*${PLAIN_NAME_AT_END}`, 'i') },
  // "anushka is my handle", "instagram: anushka is my username", "kavya is my
  // insta". Pronouns ("this is my instagram detox") are not names.
  { strong: false, re: new RegExp(`(?:^|[^a-z0-9_.])(?!(?:this|that|it|which|what|there|here|who|she|he|they)\\s)@?[a-z0-9_.]{3,30}\\s+is\\s+my\\s+(?:(?:${PLATFORMS}|${SHORT_PLATFORMS_NO_X})(?:\\s+(?:id|handle|username|user\\s?name))?|handle|username|user\\s?name)\\b`, 'i') },
  // "my instagram id is anu_23", "snapchat handle anu.k".
  { strong: true, re: new RegExp(`\\b(?:${PLATFORMS}|${SHORT_PLATFORMS})\\s*(?:id|handle|username|user name)\\s*(?:[:=-]|is\\b|was\\b)?\\s*${HANDLE}`, 'i') },
  // "my instagram username is kavya" - a plain name that ends the phrase, so
  // "my instagram username is annoying to change" stays prose.
  { strong: false, re: new RegExp(`\\b(?:${PLATFORMS}|${SHORT_PLATFORMS})\\s*(?:id|handle|username|user name)\\s*(?:[:=-]|is\\b|was\\b)?\\s*${LABELLED_NAME_AT_END}`, 'i') },
  // "my username on instagram is ana_23" - the label before the platform.
  { strong: true, re: new RegExp(`\\b(?:id|handle|username|user name)\\s+(?:on|for)\\s+(?:${PLATFORMS}|${SHORT_PLATFORMS})\\s*(?:[:=-]|is\\b|was\\b)?\\s*${HANDLE}`, 'i') },
  { strong: false, re: new RegExp(`\\b(?:id|handle|username|user name)\\s+(?:on|for)\\s+(?:${PLATFORMS}|${SHORT_PLATFORMS})\\s*(?:[:=-]|is\\b|was\\b)?\\s*${LABELLED_NAME_AT_END}`, 'i') },
  // "my insta is anu_23" / "my instagram is anushka". "my instagram is private"
  // or "my insta is full of reels" describe the account, not name it.
  { strong: true, re: new RegExp(`\\bmy\\s+(?:${PLATFORMS}|${SHORT_PLATFORMS_NO_X})\\s+(?:is|was)\\s+${HANDLE}`, 'i') },
  { strong: false, re: new RegExp(`\\bmy\\s+(?:${PLATFORMS}|${SHORT_PLATFORMS_NO_X})\\s+(?:is|was)\\s+${PLAIN_NAME_AT_END}`, 'i') },
  // With the keyword and a colon ("instagram handle: kavya sharma") any name counts.
  // "the app makes me anxious" after the colon is prose, so the first word must
  // not be a describing or function word.
  { strong: false, re: new RegExp(`\\b(?:${PLATFORMS}|${SHORT_PLATFORMS})\\s*(?:id|handle|username|user name)\\s*[:=]\\s*["'\u201c\u2018]?(?!(?:${NAME_PROSE}|${FUNCTION_WORDS})\\b)@?[a-z0-9_.]{3,}`, 'i') },
  // "add me on snapchat", "follow me on insta", "find me on discord"
  { strong: true, re: new RegExp(`(?<!\\b(?:not|never|don'?t|do not|stop|nobody|no one|won'?t)\\s+(?:to\\s+|ever\\s+)?)\\b(?:add|find|follow|message|text|ping|dm)\\s+me\\s+on\\s+(?:${PLATFORMS}|${SHORT_PLATFORMS})\\b`, 'i') },
  // Profile URLs and messaging links.
  { strong: true, re: /\b(?:facebook\.com|instagram\.com|twitter\.com|linkedin\.com|t\.me|wa\.me|youtube\.com|snapchat\.com|fb\.com|x\.com|discord\.gg|tiktok\.com|reddit\.com)\/[a-z0-9_.@-]+/i },
  // A bare @handle that is not part of an email address.
  { strong: true, re: /(?:^|[^a-z0-9._%+-])@[a-z0-9_.]{3,}/i }
];

const EMAIL_PATTERN = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i;
const PHONE_PATTERNS = [
  /(?:\+\d{1,3}[-. ]?)?\(?\d{2,4}\)?[-. ]?\d{3,4}[-. ]?\d{3,4}\b/,
  // Indian mobile numbers, often written 98765 43210.
  /(?:\+?91[-. ]?)?\b[6-9]\d{4}[-. ]?\d{5}\b/
];
// A scheme, www., a domain with a path ("ana.anything/me"), or a bare domain
// on a common TLD. An open-ended bare TLD would flag run-together sentences
// ("tired.tomorrow"), so bare domains use a list.
// No English words (so, today, life, one, us...): "tired.So I slept" is a
// sentence, not a domain. Those still count with a path ("ana.life/me").
const COMMON_TLDS = 'com|in|org|net|edu|gov|io|me|co|ai|app|dev|xyz|info|site|blog|online|store|shop|tech|website|studio|cc|tv|uk|ca|au|gg|ly|bio|biz|eu|de|ac';
const LINK_PATTERN = new RegExp(`\\b(?:https?:\\/\\/|www\\.|[a-z0-9-]+\\.[a-z]{2,24}\\/[a-z0-9_@~-]|[a-z0-9-]+\\.(?:${COMMON_TLDS})\\b)`, 'i');
// A place word followed by a number: "hostel 4", "room 212", "flat no. 12".
// It needs a locator ("my room 212", "in hostel 4", "to flat no. 12") so
// "Room 4 was empty during the exam" stays prose.
const ADDRESS_PATTERN = /\b(?:my|our|in|at|to|from|near|opposite|behind|outside|inside)\s+(?:the\s+)?(?:house|flat|room|block|sector|street|road|lane|hostel|pg|apartment|tower|wing)\s+(?:no\.?\s*|number\s*)?#?\d{1,5}[a-z]?\b/i;
// A batch year or a named department, not merely the words "college" and "1st".
const BATCH_PATTERNS = [
  /\b(?:19|20)\d{2}\s*(?:-\s*\d{2,4}\s*)?batch\b/i,
  /\bbatch\s+(?:of\s+)?(?:19|20)\d{2}\b/i,
  /\b(?:cse|ece|eee|eie|ise|mech|civil|aiml|aids|bba|bcom|bsc|ba llb)\s+(?:dept|department|branch|section)\b/i,
  /\b(?:dept\.?|department)\s+of\s+[a-z]{3,}/i
];

// Returns { crisis, pii, piiFlags, contactDetails }. contactDetails is true
// only for unmistakable contact details (phone, email, link, handle-like
// token, explicit contact request); pii also covers heuristic matches that
// ordinary writing can trip, which callers should let the writer confirm.
function scanForSafety(text) {
  const value = String(text || '');
  const lower = value.toLowerCase();
  const crisis = SAFETY_KEYWORDS.some(kw => lower.includes(kw));
  const piiFlags = [];
  let contactDetails = false;
  const flag = (name, strong) => { piiFlags.push(name); if (strong) contactDetails = true; };

  if (CONTACT_PHRASES.some(phrase => lower.includes(phrase)) || CONTACT_REQUEST.test(value) || DM_REQUEST.test(value)) flag('personal_identifier_keyword', true);
  if (PHONE_PATTERNS.some(pattern => pattern.test(value))) flag('phone_or_whatsapp', true);
  if (EMAIL_PATTERN.test(value)) flag('email', true);
  if (LINK_PATTERN.test(value)) flag('external_link', true);
  if (ADDRESS_PATTERN.test(value)) flag('address_or_hostel', false);
  if (BATCH_PATTERNS.some(pattern => pattern.test(value))) flag('college_department_batch_combo', false);
  const social = SOCIAL_PATTERNS.filter(pattern => pattern.re.test(value));
  if (social.length) flag('social_or_messaging_handle', social.some(pattern => pattern.strong));

  const uniqueFlags = Array.from(new Set(piiFlags));
  return { crisis, pii: uniqueFlags.length > 0, piiFlags: uniqueFlags, contactDetails };
}

module.exports = { scanForSafety, SAFETY_KEYWORDS };
