/** Read TAP diagnostic fields, not error words quoted inside an assertion message. */
export function controlOutcome(status, text) {
    if (status === 0) return "survived"
    const diagnostics = [
        ...text.replaceAll("\r\n", "\n").matchAll(/^( *)---\n([\s\S]*?)^\1\.\.\.$/gm),
    ]
        .map(([, indent, body]) => {
            const field = (name) =>
                body.match(new RegExp(`^${indent}${name}: ['\"]?([^'\"\\n]+)`, "m"))?.[1]
            return { code: field("code"), failure: field("failureType") }
        })
        .filter(({ failure }) => failure !== undefined && failure !== "subtestsFailed")
    return diagnostics.length > 0 && diagnostics.every(({ code }) => code === "ERR_ASSERTION")
        ? "killed"
        : "invalid"
}

/** A matching header or a passed suite is not a passing assertion case. */
export function matchedPassingTest(text, pattern) {
    const wanted = new RegExp(pattern)
    return [...text.replaceAll("\r\n", "\n").matchAll(
        /^( *)ok \d+ - ([^\n]+)\n\1  ---\n([\s\S]*?)^\1  \.\.\.$/gm,
    )].some(([, indent, name, body]) =>
        !/ # (?:SKIP|TODO)\b/i.test(name) &&
        new RegExp(`^${indent}  type: ['"]?test['"]?$`, "m").test(body) &&
        wanted.test(name),
    )
}
