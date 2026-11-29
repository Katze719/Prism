require 'securerandom'

if options['trust']
  application = Doorkeeper::Application.find_by!(uid: options.fetch('client_id'), name: options.fetch('name'))
  application.update!(redirect_uri: options.fetch('callback'), trusted: true)
else
  administrator = User.find_by!(username: 'root')
  credential = administrator.personal_access_tokens.build(
    name: 'Prism local fixture setup', scopes: ['api'], expires_at: Date.current.tomorrow
  )
  secret = "glpat-#{SecureRandom.hex(24)}"
  credential.set_token(secret)
  credential.save!
  puts "PRISM_FIXTURE_TOKEN=#{secret}"
end
