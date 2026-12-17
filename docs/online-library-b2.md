# Online library: Backblaze B2 setup

The online library stores each book's PDF in a **private** Backblaze B2 bucket. MongoDB keeps only the
book data and the file's key; nothing is stored on the Render disk. The API hands out short-lived signed
URLs: the browser uploads straight to B2 (admins with online access) and reads straight from B2 (readers).

## 1. Create the bucket

B2 web console → **Buckets** → **Create a Bucket**

- Name: e.g. `markaz-library-books` (globally unique)
- Files in bucket: **Private**
- Default encryption: optional (Enable is fine). Object Lock: **off**.

On the bucket's page, note the **Endpoint**, e.g. `s3.eu-central-003.backblazeb2.com`.
The region is the middle part: `eu-central-003`.

### Lifecycle (important)

B2 keeps every version of a file by default, so deleted or replaced PDFs would keep using (and
billing) storage. Bucket → **Lifecycle Settings** → **Keep only the last version of the file**.

## 2. Create an application key

B2 console → **Application Keys** → **Add a New Application Key**

- Name: `library-backend`
- Allow access to bucket: **only the bucket above**
- Type of access: **Read and Write**

Copy the **keyID** and the **applicationKey** right away (the key is shown only once).

## 3. CORS rule on the bucket

The browser talks to B2 directly, so the bucket must allow the site's origin.
Bucket → **CORS Rules** → **Use advanced CORS rules** (or `b2 bucket update --cors-rules '…'`), and paste:

```json
[
  {
    "corsRuleName": "libraryFrontend",
    "allowedOrigins": ["https://markzalmostafa.net", "http://localhost:4200"],
    "allowedOperations": ["s3_get", "s3_head", "s3_put"],
    "allowedHeaders": ["content-type", "range"],
    "exposeHeaders": ["Content-Length", "Content-Range", "Accept-Ranges", "ETag"],
    "maxAgeSeconds": 3600
  }
]
```

- `s3_put` + `content-type`: admins with online access upload PDFs with a signed PUT.
- `s3_get` + `range`, and the exposed `Content-Length` / `Content-Range` / `Accept-Ranges`: the reader
  (pdf.js) downloads only the pages being read.
- Add `https://www.markzalmostafa.net` too if the site is also served from `www`. Remove
  `http://localhost:4200` if you don't test uploads locally.

## 4. Environment variables (Render → the API service → Environment)

| Variable | Value |
|---|---|
| `B2_KEY_ID` | the keyID |
| `B2_APPLICATION_KEY` | the applicationKey |
| `B2_BUCKET` | the bucket name |
| `B2_ENDPOINT` | `https://s3.<region>.backblazeb2.com` (from the bucket page) |
| `B2_REGION` | `<region>`, e.g. `eu-central-003` |
| `PDF_MAX_MB` | `1024` (largest upload; the frontend's `MAX_PDF_MB` should match) |
| `DOCUMENT_URL_TTL_SECONDS` | `600` (how long a "read" link stays valid) |

Never commit these values; `.env` is git-ignored and `.env.example` only has placeholders.
Until the B2 variables are set, the document endpoints answer 503 and the reader says storage is not
configured; the rest of the app is unaffected.

## 5. Roles and the first superadmin

| Role | Can do |
|---|---|
| `user` | Browse the public library; borrow. |
| `admin` | Manage the physical library (books, authors, publishers, bulk updates, exports, display screen). |
| `superadmin` | Everything an admin can, plus the users dashboard (`/admin/users`): promote/demote admins and grant/revoke the online library. Always has the online library. |

The online library is a separate permission, `online_library`, given per account from the users dashboard.
An admin without it doesn't see `online_only` books anywhere (not even through `/books/:id` edit/delete) and
can't manage online books; with it, an admin can add, edit, hide/publish and delete them.

A superadmin is never created through the API or the dashboard (and can't be demoted there), so the first
one, and any later one, is made with a script, run once from a machine that has the production `.env`:

```sh
NODE_ENV=production node scripts/make-superadmin.js <username-or-email>
# to undo: NODE_ENV=production node scripts/make-superadmin.js <username-or-email> --demote
```

Without `NODE_ENV=production` it uses `MONGO_URI_LOCAL`. Before this is run, nobody can open the users
dashboard, and existing admins no longer see the online library until a superadmin grants it.

## How it works

- `GET /books/:id/document` returns `{ url, expiresAt }`, a signed GET URL valid for
  `DOCUMENT_URL_TTL_SECONDS`. Public books: anyone. `online_only` books: superadmins, and admins/users
  with the `online_library` permission; everyone else gets 404, like a book that doesn't exist.
- Uploading (admins with the online library): `POST /online/books/:id/document/upload-url` → the browser PUTs the file to the
  signed URL (Content-Type and exact size are part of the signature) → `POST …/document/complete`, where
  the API checks the object in B2 (size limit, starts with `%PDF-`) and attaches it to the book. A
  replaced file is deleted. Deleting a book deletes its file.
- Keys look like `books/<bookId>/<uuid>.pdf`. An upload that is started but never completed (closed tab)
  leaves an unattached file under its book's folder; such files can be found by listing `books/<id>/` and
  comparing with the book's `document.key`.
