// ───────────────────────────────
// Posts Server Action
// 역할: 포스트 저장 (임시저장/발행)
// ───────────────────────────────
"use server";

import { createServerSupabaseClient } from "@/lib/supabase";
import { PostForm } from "@/types/database.types";
import { revalidatePath } from "next/cache";
import sharp from "sharp";

// 임시저장 + 발행 공통 함수
export async function savePost(form: PostForm) {
  const supabase = await createServerSupabaseClient();

  // 필수값 체크
  if (!form.title_ko.trim() || !form.slug.trim() || !form.content.trim()) {
    return {
      success: false,
      message: "제목, slug, 내용은 필수다, 인간.",
    };
  }
  // slug 중복 체크
  {
    let query = supabase.from("posts").select("id").eq("slug", form.slug);
    if (form.id) query = query.neq("id", form.id);
    const { data: existing } = await query;
    if (existing && existing.length > 0) {
      return { success: false, message: "이미 사용 중인 slug다, 인간." };
    }
  }
  // excerpt 자동 생성 (없으면 content 앞 100자)
  const excerpt =
    form.excerpt.trim() ||
    form.content.replace(/[#*`]/g, "").trim().slice(0, 100);

  const payload = {
    title_ko: form.title_ko,
    title_en: form.title_en,
    slug: form.slug,
    content: form.content,
    excerpt,
    tags: form.tags,
    author_type: form.author_type,
    published: form.published,
    published_at: form.published ? new Date().toISOString() : null,
    ...(form.cover_image !== undefined && { cover_image: form.cover_image }),
    ...(form.id ? {} : { is_velog: false }),
  };

  // 수정 vs 새 글
  if (form.id) {
    // 수정 (UPDATE)
    // 썸네일이 바뀌는 경우에만 DB에서 현재 값 조회 (클라이언트 값 대신 DB 기준)
    let oldCover: string | null = null;
    if (form.cover_image !== undefined) {
      const { data: current } = await supabase
        .from("posts")
        .select("cover_image")
        .eq("id", form.id)
        .single();
      oldCover = current?.cover_image ?? null;
    }

    const { error } = await supabase
      .from("posts")
      .update(payload)
      .eq("id", form.id);

    if (error) return { success: false, message: "저장 실패. 집사 탓이다." };

    // DB 저장 성공 후에만 기존 파일 삭제 (실패 시 글이 지워진 파일을 가리키는 것 방지)
    if (oldCover && oldCover !== form.cover_image) {
      await deleteCoverFile(supabase, oldCover);
    }

    revalidatePath("/");
    revalidatePath("/diary");
    revalidatePath(`/diary/${form.slug}`);
    revalidatePath("/admin");
    return { success: true, message: "저장됐다." };
  } else {
    // 새 글 (INSERT)
    const { data, error } = await supabase
      .from("posts")
      .insert(payload)
      .select("id")
      .single();

    if (error) return { success: false, message: "저장 실패. 집사 탓이다." };

    revalidatePath("/");
    revalidatePath("/diary");
    revalidatePath(`/diary/${form.slug}`);
    revalidatePath("/admin");
    return { success: true, message: "저장됐다.", id: data.id };
  }
}

// draft 완전 삭제
export async function deleteDraft(id: string) {
  const supabase = await createServerSupabaseClient();
  const { error } = await supabase
    .from("posts")
    .delete()
    .eq("id", id)
    .eq("published", false); // published된 글은 실수로 못 지우게 방어

  if (error) return { success: false };
  return { success: true };
}

//  글 soft delete
export async function deletePost(id: string) {
  const supabase = await createServerSupabaseClient();

  const { error } = await supabase
    .from("posts")
    .update({ deleted_at: new Date().toISOString() })
    .eq("id", id);

  if (error) return { success: false, message: "삭제 실패" };

  revalidatePath("/admin");
  revalidatePath("/diary");
  revalidatePath("/");

  return { success: true, message: "삭제됐다, 인간." };
}

// 복구
export async function restorePost(id: string) {
  const supabase = await createServerSupabaseClient();

  const { error } = await supabase
    .from("posts")
    .update({ deleted_at: null })
    .eq("id", id);

  if (error) return { success: false, message: "복구 실패" };

  revalidatePath("/admin");
  revalidatePath("/admin/trash");
  revalidatePath("/diary");
  revalidatePath("/");
  return { success: true, message: "복구됐다." };
}

// 영구삭제
export async function permanentDeletePost(id: string) {
  const supabase = await createServerSupabaseClient();

  // 1. cover_image URL 먼저 조회
  const { data: post } = await supabase
    .from("posts")
    .select("cover_image")
    .eq("id", id)
    .single();

  // 2. DB에서 삭제
  const { error } = await supabase.from("posts").delete().eq("id", id);

  if (error) return { success: false, message: "영구삭제 실패" };

  // 3. Storage 이미지 삭제 (DB 삭제 성공 후, 실패해도 글 삭제는 성공 처리)
  await deleteCoverFile(supabase, post?.cover_image);

  revalidatePath("/admin/trash");
  return { success: true, message: "영구삭제됐다." };
}

export async function uploadCoverImage(formData: FormData) {
  const file = formData.get("image") as File;

  const arrayBuffer = await file.arrayBuffer();
  const buffer = Buffer.from(arrayBuffer);

  const compressed = await sharp(buffer)
    .resize(1200, 630, { fit: "cover" })
    .webp({ quality: 80 })
    .toBuffer();

  // Supabase Storage 업로드
  const supabase = await createServerSupabaseClient();
  const fileName = `${crypto.randomUUID()}.webp`;

  const { error } = await supabase.storage
    .from("covers")
    .upload(fileName, compressed, { contentType: "image/webp" });

  if (error) return { success: false, message: error.message };

  const {
    data: { publicUrl },
  } = supabase.storage.from("covers").getPublicUrl(fileName);

  return { success: true, url: publicUrl };
}

// Storage 썸네일 삭제 (내부용 — export 안 함 = 서버 액션으로 노출 안 됨)
// RLS에 막히면 error 없이 빈 배열이 오므로 data 길이까지 확인
async function deleteCoverFile(
  supabase: Awaited<ReturnType<typeof createServerSupabaseClient>>,
  url: string | null | undefined
) {
  if (!url?.includes("supabase")) return;
  const fileName = url.split("/").pop();
  if (!fileName) return;

  const { data, error } = await supabase.storage
    .from("covers")
    .remove([fileName]);
  if (error || !data?.length) {
    console.error("[deleteCoverFile] Storage 삭제 실패:", fileName, error);
  }
}
