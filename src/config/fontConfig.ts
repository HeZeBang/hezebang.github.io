import type { FontConfig, ResolvedFontOptions } from "../types/fontConfig.ts";
import { withUserConfig } from "../utils/config-overlay.ts";
import { resolveFontOptions as resolve } from "../utils/font-options.ts";

/**
 * 全站字体配置。
 * - body：Material Design 3 默认字体 Roboto（拉丁字母/数字/标点）
 * - cjk：Noto Sans SC（与原 Firefly 站点一致的中文字体，构建期子集化为 woff2）
 * - mono：JetBrains Mono（代码块/终端）
 */
export const fontConfig: FontConfig = withUserConfig("font", {
	mode: "custom",
	fontFamilies: [
		{
			id: "roboto-body",
			family: "Roboto",
			role: "body",
			source: "fontsource",
			variants: [
				{
					file: "@fontsource/roboto/400.css",
					weight: 400,
					style: "normal",
				},
				{
					file: "@fontsource/roboto/500.css",
					weight: 500,
					style: "normal",
				},
				{
					file: "@fontsource/roboto/700.css",
					weight: 700,
					style: "normal",
				},
			],
			fallback: ["ui-sans-serif", "system-ui", "sans-serif"],
			display: "swap",
			preload: false,
		},
		{
			id: "noto-sans-sc-cjk",
			family: "Noto Sans SC",
			role: "cjk",
			source: "local",
			variants: [
				{
					file: "src/assets/fonts/NotoSansSC-VF.ttf",
					weight: "100 900",
					style: "normal",
				},
			],
			fallback: ["system-ui", "sans-serif"],
			display: "swap",
			preload: false,
			licenseFile: "src/assets/fonts/NotoSansSC-LICENSE.txt",
		},
		{
			id: "jetbrains-mono",
			family: "JetBrains Mono",
			role: "mono",
			source: "fontsource",
			variants: [
				{
					file: "@fontsource-variable/jetbrains-mono/index.css",
					weight: "100 800",
					style: "normal",
				},
				{
					file: "@fontsource-variable/jetbrains-mono/wght-italic.css",
					weight: "100 800",
					style: "italic",
				},
			],
			fallback: [
				"ui-monospace",
				"SFMono-Regular",
				"Menlo",
				"Monaco",
				"Consolas",
				"monospace",
			],
			display: "swap",
			preload: false,
		},
	],
	subsetting: {
		enable: true,
		includeContent: true,
		includeI18n: true,
		includeConfig: true,
		includeCommon: true,
		allowRemoteText: true,
	},
	budget: {
		maxTotalBytes: 6 * 1024 * 1024,
		maxFamilyBytes: 4 * 1024 * 1024,
	},
});

export const resolvedFontOptions: ResolvedFontOptions = resolve(fontConfig);

export const resolveFontOptions: (config: FontConfig) => ResolvedFontOptions =
	resolve;
