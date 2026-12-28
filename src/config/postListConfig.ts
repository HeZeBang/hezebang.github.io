import type { PostCardWidth, PostListConfig } from "@/types/postListConfig";
import { withUserConfig } from "../utils/config-overlay.ts";

export const postListConfig: PostListConfig = withUserConfig("postList", {
	pageSize: 10,
	layout: {
		mode: "list",
		cover: "right",
		cardWidth: "regular",
	},
});

export const POST_CARD_MIN_WIDTH: Record<PostCardWidth, string> = {
	compact: "20rem",
	regular: "24rem",
	relaxed: "28rem",
};
