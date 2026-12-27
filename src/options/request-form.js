// The developer's Google Form for requests. The answers go to the sheet behind it.
// If a question is replaced in the form, its number changes: update it here
// (in the form: three dots > Pre-fill form > Get link shows the numbers).
const FORM = 'https://docs.google.com/forms/d/e/1FAIpQLScOg1JDdGpdUtx0lc5bE-Q7EoKtR_uAhextx6qETg3MHK89cQ/viewform';
const FIELDS = { id: 'entry.654195473', version: 'entry.527084233', text: 'entry.872583635', fixes: 'entry.1820433412' };
const MAX_URL = 7000;                  // longer addresses are refused

// The form with the request filled in. Google gets it when the form opens; the developer only when the user presses Submit.
export function formUrl(request) {
  const url = (text) => `${FORM}?${new URLSearchParams({
    usp: 'pp_url', [FIELDS.id]: request.id, [FIELDS.version]: request.version, [FIELDS.text]: text,
    [FIELDS.fixes]: (request.fixes ?? []).map(([from, to]) => `${from} -> ${to}`).join(', ') || 'none' })}`;
  let text = request.text;
  while (url(text).length > MAX_URL) text = `${Array.from(text).slice(0, -50).join('')}...`;
  return url(text);
}
