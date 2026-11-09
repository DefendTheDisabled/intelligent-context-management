// Author: Partner-Opus 2026-11-09T04:35-06:00
/** `/icm import`'s argument grammar (A7 delta F4). Dependency-free: the shared `/icm` dispatcher
 *  (lib/hooks.ts) imports it without loading the converter. */
export const IMPORT_USAGE =
    "Usage: /icm import [--apply] [<packet path>]. Without --apply it is a dry run and changes nothing. " +
    `Quote a path that contains spaces: "C:/my packets/packet.json".`

/** A7 delta F4: `/icm import`'s own argument grammar, applied to the text after `import` so a packet
 *  path keeps its spaces (the shared `/icm` dispatcher splits on whitespace). Tokens are separated by
 *  whitespace; inside "..." or '...' whitespace and the other quote character are literal; adjacent
 *  segments join into one token; there are no escapes, so a backslash is an ordinary path character.
 *  Returns undefined for an unterminated quote. Never shell input: nothing is evaluated. */
export function splitImportArguments(text: string): string[] | undefined {
    const tokens: string[] = []
    let token: string | undefined
    for (let index = 0; index < text.length; index++) {
        const char = text[index]
        if (char === '"' || char === "'") {
            const close = text.indexOf(char, index + 1)
            if (close < 0) return undefined
            token = (token ?? "") + text.slice(index + 1, close)
            index = close
        } else if (/\s/.test(char)) {
            if (token !== undefined) tokens.push(token)
            token = undefined
        } else token = (token ?? "") + char
    }
    if (token !== undefined) tokens.push(token)
    return tokens
}

/** The inverse of splitImportArguments for one path: `splitImportArguments(quoteImportPath(p))`
 *  is `[p]` for every non-empty path. A double quote inside travels single-quoted. */
export function quoteImportPath(path: string): string {
    if (/^[^\s"']+$/.test(path)) return path
    return `"${path.replaceAll('"', `"'"'"`)}"`
}
