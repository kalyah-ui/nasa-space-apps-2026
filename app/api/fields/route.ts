import { NextResponse } from "next/server";
import { createField, getFieldCatalogBounds, listFields, type FieldBounds } from "@/lib/fields/store";
import { InvalidFieldError } from "@/lib/fields/validation";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function parseBounds(request: Request): FieldBounds | null {
  const value = new URL(request.url).searchParams.get("bbox");
  if (!value) return null;
  const bounds = value.split(",").map(Number);
  if (bounds.length !== 4 || bounds.some((coordinate) => !Number.isFinite(coordinate))) return null;
  if (bounds[0] >= bounds[2] || bounds[1] >= bounds[3]) return null;
  return bounds as FieldBounds;
}

export async function GET(request: Request) {
  try {
    const bounds = parseBounds(request);
    if (!bounds) {
      return NextResponse.json({ type: "FeatureCollection", features: [], bounds: await getFieldCatalogBounds() }, {
        headers: { "Cache-Control": "no-store" },
      });
    }
    return NextResponse.json(await listFields(bounds), {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    console.error("Could not load fields", error);
    return NextResponse.json(
      {
        message:
          "Field boundaries are unavailable because the server could not access the private field catalog. Check its Google Cloud credentials and bucket permissions.",
      },
      { status: 500 },
    );
  }
}

export async function POST(request: Request) {
  try {
    const body = (await request.json()) as { name?: unknown; geometry?: unknown };
    return NextResponse.json(await createField(body.name, body.geometry), {
      status: 201,
    });
  } catch (error) {
    if (error instanceof InvalidFieldError) {
      return NextResponse.json({ message: error.message }, { status: 400 });
    }
    console.error("Could not create field", error);
    return NextResponse.json(
      { message: "The field could not be saved." },
      { status: 500 },
    );
  }
}
