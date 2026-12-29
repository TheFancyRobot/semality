// A sync round first inventories the visible folder tree, then consumes the
// saved message delta for each eligible folder. Each step is checkpointable.
import { Schema } from "effect";

export const maxGraphFolders = 512;
export const maxInventoryPages = 2048;
const folderId = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9_+=/\-]{1,2048}$/),
);
const link = Schema.String.check(Schema.isBetweenLength(1, 16384));
export const graphFolderRef = Schema.Struct({ id: folderId });
export const graphInbox = Schema.Struct({
  id: folderId,
  displayName: Schema.String.check(Schema.isBetweenLength(1, 4096)),
  isHidden: Schema.Boolean,
});
export const folderList = Schema.Struct({
  value: Schema.Array(
    Schema.Struct({
      id: folderId,
      displayName: Schema.optionalKey(
        Schema.String.check(Schema.isBetweenLength(1, 4096)),
      ),
      parentFolderId: folderId,
      childFolderCount: Schema.Int.check(
        Schema.isBetween({ minimum: 0, maximum: 2147483647 }),
      ),
      isHidden: Schema.Boolean,
      "@odata.type": Schema.optionalKey(Schema.String),
    }),
  ).check(Schema.isMaxLength(1000)),
  "@odata.nextLink": Schema.optionalKey(link),
});
const records = Schema.Array(
  Schema.Struct({
    id: folderId,
    link: Schema.NullOr(link),
    initial: Schema.optionalKey(Schema.Boolean),
  }),
).check(Schema.isMaxLength(maxGraphFolders));
const inventory = Schema.Struct({
  exclude: Schema.Array(folderId).check(Schema.isMaxLength(3)),
  found: Schema.Array(folderId).check(Schema.isMaxLength(maxGraphFolders)),
  queue: Schema.Array(Schema.NullOr(folderId)).check(
    Schema.isMaxLength(maxGraphFolders + 1),
  ),
  pages: Schema.Int,
  link: Schema.NullOr(link),
});
export const graphCursor = Schema.Struct({
  provider: Schema.Literals(["hotmail", "microsoft365"]),
  v: Schema.Literal(2),
  stage: Schema.Literals(["start", "inventory", "messages"]),
  records,
  index: Schema.Int,
  inventory: Schema.NullOr(inventory),
});
export type GraphState = typeof graphCursor.Type;
export const newRound = (provider: GraphState["provider"], r: typeof records.Type): GraphState => ({
  provider,
  v: 2,
  stage: "start",
  records: r,
  index: 0,
  inventory: null,
});

const root = "https://graph.microsoft.com/v1.0/me/mailFolders";
export function folderListUrl(
  parent: string | null,
  next: string | null,
  names = false,
) {
  if (!next) {
    const path =
      parent === null
        ? root
        : root + "/" + encodeURIComponent(parent) + "/childFolders";
    return (
      path +
      "?$select=id,parentFolderId,childFolderCount,isHidden" +
      (names ? ",displayName" : "") +
      "&$top=100"
    );
  }
  const url = new URL(next);
  if (
    url.origin !== "https://graph.microsoft.com" ||
    url.username ||
    url.password ||
    url.hash ||
    !url.search
  )
    throw Error();
  // Continue the original collection query only. Expansions could request
  // messages or child resources outside this inventory step.
  for (const [key, value] of url.searchParams) {
    const name = key.toLowerCase();
    if (
      ![
        "$select",
        "$top",
        "$skip",
        "$skiptoken",
        "includehiddenfolders",
      ].includes(name)
    )
      throw Error();
    if (name === "includehiddenfolders" && value.toLowerCase() !== "false")
      throw Error();
  }
  if (parent === null) {
    if (!/^\/v1\.0\/me\/mailfolders$/i.test(url.pathname)) throw Error();
  } else {
    const path =
      /^\/v1\.0\/me\/mailfolders(?:\/([^/]+)|\('([^']+)'\))\/childfolders$/i.exec(
        url.pathname,
      );
    if (!path || decodeURIComponent(path[1] ?? path[2]) !== parent)
      throw Error();
  }
  return next;
}
