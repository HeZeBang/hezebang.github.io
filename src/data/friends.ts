/**
 * 友情链接数据配置。
 * 用于管理友情链接页面的数据：src/pages/friends.astro → organisms/FriendSection。
 */
export interface FriendItem {
	id: number;
	title: string;
	imgurl: string;
	desc: string;
	siteurl: string;
	tags: string[];
}

export const friendsData: FriendItem[] = [
	{
		id: 1,
		title: "GeekPie_",
		imgurl: "https://avatars.githubusercontent.com/u/10986330?s=200&v=4",
		desc: "一个秉承开源与合作理念，不断追求思想进步和技术前沿的学生组织。",
		siteurl: "https://geekpie.club",
		tags: ["Assosication"],
	},
	{
		id: 2,
		title: "TUNA",
		imgurl: "https://tuna.moe/assets/img/logo-small-dark@2x.png",
		desc: "欢迎加入 TUNA 协会！",
		siteurl: "https://tuna.moe/",
		tags: ["Assosication"],
	},
	{
		id: 3,
		title: "Astatine Ai",
		imgurl: "https://avatars.githubusercontent.com/u/47201556?v=4",
		desc: "强啊%%%",
		siteurl: "https://github.com/AstatineAi",
		tags: ["GitHub"],
	},
	{
		id: 4,
		title: "云朵角落",
		imgurl: "https://image.honahec.cc/avatar.png",
		desc: "Honahec's Blog",
		siteurl: "https://blog.honahec.cc",
		tags: ["Blog"],
	},
	{
		id: 5,
		title: "Yangyu Chen",
		imgurl: "https://avatars.githubusercontent.com/u/8191303?v=4",
		desc: "期待下次一起写项目！",
		siteurl: "https://blog.cyyself.name/",
		tags: ["Blog"],
	},
];

export function getFriendsList(): FriendItem[] {
	return friendsData;
}

export function getShuffledFriendsList(): FriendItem[] {
	const shuffled = [...friendsData];
	for (let i = shuffled.length - 1; i > 0; i--) {
		const j = Math.floor(Math.random() * (i + 1));
		[shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
	}
	return shuffled;
}
