import { cpSync, existsSync, rmSync } from "node:fs";
import path from "node:path";

const src = path.resolve("dist/pagefind");
const staticDir = path.resolve(".vercel/output/static");
const dest = path.join(staticDir, "pagefind");

if (!existsSync(src)) {
	console.error(`[copy-pagefind] Pagefind output not found: ${src}`);
	process.exit(1);
}

if (existsSync(staticDir)) {
	rmSync(dest, { recursive: true, force: true });
	cpSync(src, dest, { recursive: true });
	console.log(`[copy-pagefind] Copied ${src} -> ${dest}`);
} else {
	console.log(`[copy-pagefind] No Vercel static output found, skipped copy: ${staticDir}`);
}
