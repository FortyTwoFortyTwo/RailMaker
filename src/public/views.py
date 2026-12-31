from django.shortcuts import render


def is_hard_refresh(request):
    """Whether the browser asked to bypass its cache, as a hard refresh (Ctrl+Shift+R or
    Ctrl+F5) does: Cache-Control: no-cache, or Pragma: no-cache from older browsers. A
    normal reload sends Cache-Control: max-age=0 instead."""
    cache_control = request.headers.get("Cache-Control", "").lower()
    return "no-cache" in cache_control or request.headers.get("Pragma", "").lower() == "no-cache"


def index(request):
    # A hard refresh also clears the map's saved railway filters (see railways.js).
    return render(request, "public/index.html", {"reset_filters": is_hard_refresh(request)})
