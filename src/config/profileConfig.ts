import type { ProfileConfig } from "@/types/config";
import { withUserConfig } from "../utils/config-overlay.ts";

/**
 * 博主资料：头像 / 名称 / 简介 / 社交链接（侧栏 Profile 卡片、页脚、导航抽屉等消费）。
 * 类型见 src/types/config.ts。
 */
export const profileConfig: ProfileConfig = withUserConfig("profile", {
	avatar: "assets/images/avatar.jpg",
	name: "ZAMBAR",
	drawerIllustration: "assets/images/drawer.png",
	bio: "糌粑 @ ShanghaiTech",
	links: [
		{
			name: "GitHub",
			icon: "fa7-brands:github",
			url: "https://github.com/HeZeBang",
		},
		{
			name: "Email",
			icon: "fa7-solid:envelope",
			url: "mailto:zambar@163.com",
		},
		{
			name: "Telegram",
			icon: "fa7-brands:telegram",
			url: "https://t.me/zambar_dev#",
		},
		{
			name: "LinkedIn",
			icon: "fa7-brands:linkedin",
			url: "https://www.linkedin.com/in/hezebang/",
		},
		{
			name: "RSS",
			icon: "fa7-solid:rss",
			url: "/rss/",
		},
	],
});
