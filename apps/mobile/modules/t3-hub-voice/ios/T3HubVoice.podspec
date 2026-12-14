Pod::Spec.new do |s|
  s.name = 'T3HubVoice'
  s.version = '1.0.0'
  s.summary = 'Native full-duplex voice audio engine for T3 Project Hub.'
  s.author = 'T3 Tools'
  s.homepage = 'https://t3tools.com'
  s.platform = :ios, '18.0'
  s.source = { :path => '.' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.source_files = '*.swift'
  s.frameworks = 'AVFoundation', 'AudioToolbox'
end
