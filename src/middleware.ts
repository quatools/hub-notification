import { createServerClient } from '@supabase/ssr'
import { NextResponse, type NextRequest } from 'next/server'
import { isForeignWrite } from '@/lib/same-origin'

/** Routes d'écriture appelées par les pages du hub avec la session du navigateur. */
const SESSION_API = /^\/api\/(admin|user|developer|operator)\//

export async function middleware(request: NextRequest) {
  if (
    !['GET', 'HEAD', 'OPTIONS'].includes(request.method) &&
    SESSION_API.test(request.nextUrl.pathname) &&
    isForeignWrite(request)
  ) {
    return NextResponse.json({ error: 'Demande refusée : elle ne vient pas du hub.' }, { status: 403 })
  }

  let supabaseResponse = NextResponse.next({
    request,
  })

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll()
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value }) =>
            request.cookies.set(name, value)
          )
          supabaseResponse = NextResponse.next({
            request,
          })
          cookiesToSet.forEach(({ name, value, options }) =>
            supabaseResponse.cookies.set(name, value, options)
          )
        },
      },
    }
  )

  // Rafraîchir la session
  await supabase.auth.getUser()

  return supabaseResponse
}

export const config = {
  matcher: [
    '/((?!_next/static|_next/image|favicon.ico|volet/|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)',
  ],
}
