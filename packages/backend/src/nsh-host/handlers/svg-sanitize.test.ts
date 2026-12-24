import { performance } from "node:perf_hooks";
import { expect, it } from "vitest";
import { looksLikeSvg, sanitizeSvg } from "./svg-sanitize";

it("strips XML namespace-prefixed active tags (2A: <s:script>, <h:script>, <s:foreignObject>, <s:animate>, <s:set>)", () => {
	const input =
		'<svg xmlns="http://www.w3.org/2000/svg" xmlns:s="http://www.w3.org/2000/svg" xmlns:h="http://www.w3.org/1999/xhtml">' +
		"<s:script>alert(1)</s:script><h:script>alert(2)</h:script>" +
		'<s:foreignObject><h:iframe src="javascript:alert(3)"/></s:foreignObject>' +
		'<s:animate attributeName="href" values="javascript:alert(4)"/>' +
		'<s:set attributeName="href" to="javascript:alert(5)"/>' +
		'<rect width="10" height="10"/></svg>';
	const out = sanitizeSvg(input);
	expect(out).not.toMatch(/script|foreignobject|iframe|animate|alert\(|javascript:|xmlns:s|xmlns:h/i);
	expect(out).toContain('<rect width="10" height="10"/>');
});

it("prevents 6-layer nested <set/> reconstruction of <script> and <!DOCTYPE/!ENTITY> (2B)", () => {
	const nestedScript =
		'<svg xmlns="http://www.w3.org/2000/svg"><s<s<s<s<s<s<set/>et/>et/>et/>et/>et/>cript>alert(1)</s<s<s<s<s<s<set/>et/>et/>et/>et/>et/>cript></svg>';
	const outScript = sanitizeSvg(nestedScript);
	expect(outScript).not.toMatch(/<script/i);

	const nestedDoctype =
		'<svg xmlns="http://www.w3.org/2000/svg"><!DOC<s<s<s<s<s<set/>et/>et/>et/>et/>et/>TYPE svg [<!ENT<s<s<s<s<s<set/>et/>et/>et/>et/>et/>ITY lol "lol">]></svg>';
	const outDoctype = sanitizeSvg(nestedDoctype);
	expect(outDoctype).not.toMatch(/<!DOCTYPE|<!ENTITY/i);

	expect(() => sanitizeSvg('<!DOCTYPE svg [<!ENTITY lol "lol">]><svg/>')).toThrow(/DOCTYPE/i);
	expect(() => sanitizeSvg('<!ENTITY x "y"><svg/>')).toThrow(/entity/i);
	expect(() => sanitizeSvg("<!ATTLIST svg id ID #IMPLIED><svg/>")).toThrow(/attlist/i);
});

it("drops XML NCName dot/non-standard prefixed href attributes (2C: x.l:href)", () => {
	const input =
		'<svg xmlns="http://www.w3.org/2000/svg" xmlns:x.l="http://www.w3.org/1999/xlink">' +
		'<a x.l:href="javascript:alert(1)"><text y="10">x</text></a>' +
		'<use x.l:href="data:image/svg+xml;base64,PHN2Zy8+" href="#safe-id"/></svg>';
	const out = sanitizeSvg(input);
	expect(out).not.toMatch(/x\.l:href|javascript:|data:image|xmlns:x\.l/i);
	expect(out).toContain('href="#safe-id"');
});

it("neutralizes CSS backslash escapes, comments, XML entities in style, and external funciri url(...) (2D)", () => {
	const input =
		'<svg xmlns="http://www.w3.org/2000/svg">' +
		'<style>@\\69mport "https://evil.example/a.css"; @/**/import "https://evil.example/b.css"; rect { fill: u\\72l(https://evil.example/c.svg#x); stroke: url(#grad-1); }</style>' +
		'<rect style="background:&#x75;rl(https://evil.example/d.png); &#64;import \'https://evil.example/e.css\'" fill="url(https://evil.example/f.svg#x)" clip-path="url(#clip-1)"/></svg>';
	const out = sanitizeSvg(input);
	expect(out).not.toMatch(/evil\.example|@import|\\/i);
	expect(out).toContain("url(#grad-1)");
	expect(out).toContain('clip-path="url(#clip-1)"');
});

it("handles 200KB adversarial unclosed <script>, <style>, and <!DOCTYPE [ inputs in linear O(N) < 200ms", () => {
	const unclosedScript = `<svg>${"<script>a".repeat(22_500)}`;
	const t0 = performance.now();
	const resScript = sanitizeSvg(unclosedScript);
	const dtScript = performance.now() - t0;
	expect(resScript).not.toMatch(/<script/i);
	expect(dtScript).toBeLessThan(200);

	const unclosedStyle = `<svg>${"<style>a".repeat(25_000)}`;
	const t1 = performance.now();
	const resStyle = sanitizeSvg(unclosedStyle);
	const dtStyle = performance.now() - t1;
	expect(resStyle).toBe("<svg>");
	expect(dtStyle).toBeLessThan(200);

	const unclosedDoctype = `<svg>${"<!DOCTYPE a [".repeat(15_500)}`;
	const t2 = performance.now();
	expect(() => sanitizeSvg(unclosedDoctype)).toThrow(/DOCTYPE/i);
	const dtDoctype = performance.now() - t2;
	expect(dtDoctype).toBeLessThan(200);

	expect(looksLikeSvg(Buffer.from('<?xml version="1.0"?><!DOCTYPE svg><svg/>'))).toBe(true);
	expect(() => looksLikeSvg(Buffer.from('<!DOCTYPE svg [<!ENTITY a "b">]><svg/>'))).toThrow(/DOCTYPE/i);
});

it("blocks R2 <style> XML child injection, CSS hex-escape tags, @im@import reconstruction, entities, and image-set", () => {
	// R2-1A: self-closing active SVG elements inside <style>
	const xmlInStyle =
		'<svg xmlns="http://www.w3.org/2000/svg"><style><svg onload="alert(1)"/><script href="data:text/javascript,alert(2)"/></style></svg>';
	const out1a = sanitizeSvg(xmlInStyle);
	expect(out1a).not.toMatch(/onload|alert\(|<script/i);
	expect(out1a).toBe('<svg xmlns="http://www.w3.org/2000/svg"><style></style></svg>');

	// R2-1B: zero-< CSS hex-escape manufacturing <svg onload=.../>
	const hexTagInStyle =
		'<svg xmlns="http://www.w3.org/2000/svg"><style>\\3c svg onload="alert(1)"/\\3e</style></svg>';
	const out1b = sanitizeSvg(hexTagInStyle);
	expect(out1b).not.toContain("<svg onload");
	expect(out1b).toContain("&lt;svg");

	// R2-2A: @im@import x;port reconstruction in <style> and style="..."
	const recombinedImport =
		'<svg xmlns="http://www.w3.org/2000/svg"><style>@im@import x;port "https://evil.example/pwn.css";</style><rect style="@im@import x;port \'https://evil.example/pwn2.css\'; fill: red"/></svg>';
	const out2a = sanitizeSvg(recombinedImport);
	expect(out2a).not.toMatch(/@import/i);

	// R2-2B: #PCDATA XML entities inside <style>
	const entityInStyle =
		'<svg xmlns="http://www.w3.org/2000/svg"><style>&#x40;import "https://evil.example/a.css"; rect { fill: &#x75;rl("https://evil.example/b.svg#x"); }</style></svg>';
	const out2b = sanitizeSvg(entityInStyle);
	expect(out2b).not.toMatch(/@import|evil\.example|&#x40;|&#x75;/i);

	// R2-2C: image-set() and -webkit-image-set() external URLs
	const imageSet =
		"<svg xmlns=\"http://www.w3.org/2000/svg\"><rect style=\"background-image: image-set('https://evil.example/beacon.png' 1x); background: -webkit-image-set('https://evil.example/beacon2.png' 1x)\"/></svg>";
	const out2c = sanitizeSvg(imageSet);
	expect(out2c).not.toMatch(/image-set|evil\.example/i);
});
